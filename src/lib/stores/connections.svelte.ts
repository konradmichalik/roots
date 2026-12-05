import type {
  AllConnectionsState,
  JiraConnectionInstance,
  MocoConnectionConfig,
  JiraConnectionConfig,
  OutlookConnectionConfig,
  PersonioConnectionConfig,
  PersonioAuthToken,
  OAuthTokens
} from '../types';
import { createInitialServiceState } from '../types';
import {
  createMocoClient,
  type MocoClient,
  createJiraWorklogClient,
  type JiraWorklogClient,
  createOutlookClient,
  OutlookClient,
  createPersonioClient,
  type PersonioClient
} from '../services';
import {
  exchangeCodeForTokens,
  getStoredOAuthConfig,
  startOAuthFlow
} from '../services/outlook/oauth-manager';
import {
  getStorageItemAsync,
  setStorageItemAsync,
  removeStorageItemAsync,
  STORAGE_KEYS
} from '../utils/storage';
import { logger } from '../utils/logger';
import { withRetry } from '../utils/retry';
import { updateSettings } from './settings.svelte';

export const connectionsState = $state<AllConnectionsState>({
  moco: createInitialServiceState('moco'),
  jiraConnections: [],
  outlook: createInitialServiceState('outlook'),
  personio: createInitialServiceState('personio')
});

// Track if user has ever configured any service (persisted configs exist)
let hasConfiguredServices = $state(false);

// Moco user first name (populated on connection, not persisted)
export let mocoUserName = $state<{ value: string | null }>({ value: null });

let mocoClient: MocoClient | null = null;
const jiraClients = new Map<string, JiraWorklogClient>();
const jiraConfigs = new Map<string, JiraConnectionConfig>();
let outlookClient: OutlookClient | null = null;
let personioClient: PersonioClient | null = null;

async function migrateJiraSingleToMulti(): Promise<void> {
  const newConfigs = await getStorageItemAsync<JiraConnectionConfig[]>(STORAGE_KEYS.JIRA_CONFIGS);
  if (newConfigs) return;

  const oldConfig = await getStorageItemAsync<Record<string, unknown>>(STORAGE_KEYS.JIRA_CONFIG);
  if (!oldConfig) return;

  const migrated: JiraConnectionConfig = {
    ...(oldConfig as Omit<JiraConnectionConfig, 'id' | 'label'>),
    id: 'default',
    label: deriveLabel(oldConfig as { baseUrl?: string; instanceType?: string })
  };

  await setStorageItemAsync(STORAGE_KEYS.JIRA_CONFIGS, [migrated]);
  await removeStorageItemAsync(STORAGE_KEYS.JIRA_CONFIG);
  logger.connection('Migrated single Jira config to multi-connection format');
}

function deriveLabel(config: { baseUrl?: string; instanceType?: string }): string {
  try {
    const hostname = new URL(config.baseUrl ?? '').hostname;
    const prefix = config.instanceType === 'cloud' ? 'Cloud' : 'Server';
    return `${prefix} (${hostname})`;
  } catch {
    return config.instanceType === 'cloud' ? 'Jira Cloud' : 'Jira Server';
  }
}

export async function initializeConnections(): Promise<void> {
  await migrateJiraSingleToMulti();

  const restores: Promise<void>[] = [];

  const mocoConfig = await getStorageItemAsync<MocoConnectionConfig>(STORAGE_KEYS.MOCO_CONFIG);
  if (mocoConfig) {
    hasConfiguredServices = true;
    logger.connection('Restoring Moco connection from storage');
    restores.push(connectMoco(mocoConfig).then(() => {}));
  }

  const storedJiraConfigs = await getStorageItemAsync<JiraConnectionConfig[]>(
    STORAGE_KEYS.JIRA_CONFIGS
  );
  if (storedJiraConfigs && storedJiraConfigs.length > 0) {
    hasConfiguredServices = true;
    for (const config of storedJiraConfigs) {
      logger.connection(`Restoring Jira connection [${config.label}] from storage`);
      restores.push(connectJira(config).then(() => {}));
    }
  }

  const outlookConfig = await getStorageItemAsync<OutlookConnectionConfig>(
    STORAGE_KEYS.OUTLOOK_CONFIG
  );
  const outlookTokens = await getStorageItemAsync<OAuthTokens>(STORAGE_KEYS.OUTLOOK_TOKENS);
  if (outlookConfig && outlookTokens) {
    hasConfiguredServices = true;
    logger.connection('Restoring Outlook connection from storage');
    restores.push(restoreOutlook(outlookConfig, outlookTokens).then(() => {}));
  }

  const personioConfig = await getStorageItemAsync<PersonioConnectionConfig>(
    STORAGE_KEYS.PERSONIO_CONFIG
  );
  if (personioConfig) {
    hasConfiguredServices = true;
    logger.connection('Restoring Personio connection from storage');
    const storedToken = await getStorageItemAsync<PersonioAuthToken>(STORAGE_KEYS.PERSONIO_TOKEN);
    restores.push(restorePersonio(personioConfig, storedToken ?? undefined).then(() => {}));
  }

  // Note: hasConfiguredServices is also set in connect functions for new connections

  await Promise.allSettled(restores);
  logger.store('connections', 'Initialized');
}

export async function connectMoco(config: MocoConnectionConfig): Promise<boolean> {
  connectionsState.moco.isConnecting = true;
  connectionsState.moco.error = null;

  try {
    mocoClient = createMocoClient(config);
    const result = await mocoClient.testConnection();

    if (!result.success) {
      throw new Error(result.error || 'Moco connection failed');
    }

    connectionsState.moco.isConnected = true;
    connectionsState.moco.isConnecting = false;
    connectionsState.moco.error = null;
    connectionsState.moco.lastConnected = new Date().toISOString();
    mocoUserName.value = result.user?.firstname ?? null;

    await setStorageItemAsync(STORAGE_KEYS.MOCO_CONFIG, config);
    hasConfiguredServices = true;
    logger.connectionSuccess(`Moco connected to ${config.domain}.mocoapp.com`);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Connection failed';
    connectionsState.moco.isConnected = false;
    connectionsState.moco.isConnecting = false;
    connectionsState.moco.error = message;
    connectionsState.moco.lastConnected = null;
    mocoClient = null;
    logger.error('Moco connection failed', error);
    return false;
  }
}

export async function disconnectMoco(): Promise<void> {
  connectionsState.moco = createInitialServiceState('moco');
  mocoClient = null;
  mocoUserName.value = null;
  await removeStorageItemAsync(STORAGE_KEYS.MOCO_CONFIG);
  logger.connection('Moco disconnected');
}

export async function connectJira(config: JiraConnectionConfig): Promise<boolean> {
  let instance = connectionsState.jiraConnections.find((c) => c.id === config.id);
  if (!instance) {
    connectionsState.jiraConnections = [
      ...connectionsState.jiraConnections,
      {
        id: config.id,
        label: config.label,
        state: createInitialServiceState('jira')
      }
    ];
    // Re-fetch the proxied reference from the reactive array
    instance = connectionsState.jiraConnections.find((c) => c.id === config.id)!;
  }

  const hadPriorClient = jiraClients.has(config.id);

  instance.state.isConnecting = true;
  instance.state.error = null;

  try {
    const client = createJiraWorklogClient(config);
    const result = await client.testConnection();

    if (!result.success) {
      throw new Error(result.error || 'Jira connection failed');
    }

    if (!result.user) {
      throw new Error('Connection succeeded but user info was not returned');
    }

    jiraClients.set(config.id, client);
    jiraConfigs.set(config.id, config);

    instance.state.isConnected = true;
    instance.state.isConnecting = false;
    instance.state.error = null;
    instance.state.lastConnected = new Date().toISOString();
    instance.label = config.label;

    await persistJiraConfigs();
    hasConfiguredServices = true;
    logger.connectionSuccess(
      `Jira [${config.label}] connected as ${result.user?.displayName ?? 'unknown'}`
    );
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Connection failed';
    instance.state.isConnected = false;
    instance.state.isConnecting = false;
    instance.state.error = message;
    instance.state.lastConnected = null;
    // Only tear down client/config if this was a new connection — preserve prior working state
    if (!hadPriorClient) {
      jiraClients.delete(config.id);
      jiraConfigs.delete(config.id);
    }
    logger.error(`Jira [${config.label}] connection failed`, error);
    return false;
  }
}

export async function disconnectJira(connectionId: string): Promise<void> {
  connectionsState.jiraConnections = connectionsState.jiraConnections.filter(
    (c) => c.id !== connectionId
  );
  jiraClients.delete(connectionId);
  jiraConfigs.delete(connectionId);
  await persistJiraConfigs();
  logger.connection(`Jira [${connectionId}] disconnected`);
}

export async function reconnectJira(connectionId: string): Promise<boolean> {
  const config = jiraConfigs.get(connectionId);
  if (!config) return false;
  return connectJira(config);
}

function persistOutlookTokens(tokens: OAuthTokens): void {
  void setStorageItemAsync(STORAGE_KEYS.OUTLOOK_TOKENS, tokens);
}

/**
 * Microsoft rejected the stored grant (expired or revoked refresh token). Only this case
 * discards the tokens; the config stays so the user can sign in again without re-entering it.
 */
function handleOutlookAuthFailed(): void {
  outlookClient = null;
  connectionsState.outlook.isConnected = false;
  connectionsState.outlook.needsReauth = true;
  connectionsState.outlook.error = 'Outlook sign-in expired. Please sign in again.';
  void removeStorageItemAsync(STORAGE_KEYS.OUTLOOK_TOKENS);
  logger.connection('Cleared rejected Outlook tokens, config preserved for re-auth');
}

async function restoreOutlook(config: OutlookConnectionConfig, tokens: OAuthTokens): Promise<void> {
  const client = createOutlookClient(config, tokens, persistOutlookTokens, handleOutlookAuthFailed);
  outlookClient = client;

  try {
    const result = await withRetry(
      async () => {
        const res = await client.testConnection();
        if (!res.success) {
          throw new Error(res.error || 'Outlook connection failed');
        }
        return res;
      },
      {
        maxRetries: 3,
        baseDelayMs: 2000,
        shouldRetry: () => !connectionsState.outlook.needsReauth
      }
    );

    connectionsState.outlook.isConnected = true;
    connectionsState.outlook.needsReauth = false;
    connectionsState.outlook.lastConnected = new Date().toISOString();
    logger.connectionSuccess(`Outlook restored as ${result.user?.displayName ?? 'unknown'}`);
  } catch (error) {
    // A rejected grant has already been handled by handleOutlookAuthFailed.
    if (connectionsState.outlook.needsReauth) return;

    // Anything else (offline, timeout, Graph outage) says nothing about the tokens. Keep them
    // and the client, so the next refresh works as soon as the service is reachable again.
    connectionsState.outlook.isConnected = true;
    logger.warn('Outlook not reachable on restore, keeping stored tokens', error);
  }
}

export async function handleOutlookCallback(code: string): Promise<boolean> {
  const config = getStoredOAuthConfig();
  if (!config) {
    logger.error('Outlook OAuth config not found in session');
    return false;
  }

  connectionsState.outlook.isConnecting = true;
  connectionsState.outlook.error = null;

  try {
    const tokens = await exchangeCodeForTokens(config, code);

    outlookClient = createOutlookClient(
      config,
      tokens,
      persistOutlookTokens,
      handleOutlookAuthFailed
    );

    const result = await outlookClient.testConnection();
    if (!result.success) {
      throw new Error(result.error || 'Outlook connection failed');
    }

    connectionsState.outlook.isConnected = true;
    connectionsState.outlook.isConnecting = false;
    connectionsState.outlook.needsReauth = false;
    connectionsState.outlook.error = null;
    connectionsState.outlook.lastConnected = new Date().toISOString();

    await setStorageItemAsync(STORAGE_KEYS.OUTLOOK_CONFIG, config);
    await setStorageItemAsync(STORAGE_KEYS.OUTLOOK_TOKENS, tokens);
    hasConfiguredServices = true;
    logger.connectionSuccess(`Outlook connected as ${result.user?.displayName ?? 'unknown'}`);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Connection failed';
    connectionsState.outlook.isConnected = false;
    connectionsState.outlook.isConnecting = false;
    connectionsState.outlook.error = message;
    outlookClient = null;
    logger.error('Outlook connection failed', error);
    return false;
  }
}

export async function disconnectOutlook(): Promise<void> {
  connectionsState.outlook = createInitialServiceState('outlook');
  outlookClient = null;
  await removeStorageItemAsync(STORAGE_KEYS.OUTLOOK_CONFIG);
  await removeStorageItemAsync(STORAGE_KEYS.OUTLOOK_TOKENS);
  logger.connection('Outlook disconnected');
}

export function getMocoClient(): MocoClient | null {
  return mocoClient;
}

export function getJiraClient(connectionId?: string): JiraWorklogClient | null {
  if (connectionId) {
    return jiraClients.get(connectionId) ?? null;
  }
  if (jiraClients.size === 1) {
    return jiraClients.values().next().value ?? null;
  }
  return null;
}

export function getOutlookClient(): OutlookClient | null {
  return outlookClient;
}

export function getJiraBaseUrl(connectionId?: string): string | null {
  if (connectionId) {
    return jiraConfigs.get(connectionId)?.baseUrl ?? null;
  }
  if (jiraConfigs.size === 1) {
    return jiraConfigs.values().next().value?.baseUrl ?? null;
  }
  return null;
}

export function isJiraConnected(): boolean {
  return connectionsState.jiraConnections.some((c) => c.state.isConnected);
}

export function getJiraConnectionState(connectionId: string): JiraConnectionInstance | undefined {
  return connectionsState.jiraConnections.find((c) => c.id === connectionId);
}

export function getConnectedJiraIds(): string[] {
  return connectionsState.jiraConnections.filter((c) => c.state.isConnected).map((c) => c.id);
}

async function persistJiraConfigs(): Promise<void> {
  const configs = Array.from(jiraConfigs.values());
  await setStorageItemAsync(STORAGE_KEYS.JIRA_CONFIGS, configs);
}

export async function connectPersonio(config: PersonioConnectionConfig): Promise<boolean> {
  connectionsState.personio.isConnecting = true;
  connectionsState.personio.error = null;

  try {
    personioClient = createPersonioClient(config, undefined, async (token) => {
      await setStorageItemAsync(STORAGE_KEYS.PERSONIO_TOKEN, token);
    });

    const result = await personioClient.testConnection();
    if (!result.success) {
      throw new Error(result.error || 'Personio connection failed');
    }

    // Apply work schedule from employee data returned by testConnection
    if (result.employee) {
      const workSchedule = personioClient.getWorkSchedule(result.employee);
      if (workSchedule) {
        updateSettings({ weekdayHours: workSchedule });
        logger.store('settings', 'Updated weekdayHours from Personio', { workSchedule });
      }
    }

    connectionsState.personio.isConnected = true;
    connectionsState.personio.isConnecting = false;
    connectionsState.personio.error = null;
    connectionsState.personio.lastConnected = new Date().toISOString();

    await setStorageItemAsync(STORAGE_KEYS.PERSONIO_CONFIG, config);
    if (personioClient.getToken()) {
      await setStorageItemAsync(STORAGE_KEYS.PERSONIO_TOKEN, personioClient.getToken()!);
    }
    hasConfiguredServices = true;
    logger.connectionSuccess(`Personio connected as ${result.employeeName}`);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Connection failed';
    connectionsState.personio.isConnected = false;
    connectionsState.personio.isConnecting = false;
    connectionsState.personio.error = message;
    connectionsState.personio.lastConnected = null;
    personioClient = null;
    logger.error('Personio connection failed', error);
    return false;
  }
}

export async function disconnectPersonio(): Promise<void> {
  connectionsState.personio = createInitialServiceState('personio');
  personioClient = null;
  await removeStorageItemAsync(STORAGE_KEYS.PERSONIO_CONFIG);
  await removeStorageItemAsync(STORAGE_KEYS.PERSONIO_TOKEN);
  logger.connection('Personio disconnected');
}

async function restorePersonio(
  config: PersonioConnectionConfig,
  storedToken?: PersonioAuthToken
): Promise<void> {
  try {
    personioClient = createPersonioClient(config, storedToken, async (token) => {
      await setStorageItemAsync(STORAGE_KEYS.PERSONIO_TOKEN, token);
    });

    const result = await personioClient.testConnection();
    if (!result.success) {
      throw new Error(result.error || 'Personio restore failed');
    }

    connectionsState.personio.isConnected = true;
    connectionsState.personio.lastConnected = new Date().toISOString();
    logger.connectionSuccess(`Personio restored as ${result.employeeName}`);
  } catch (error) {
    personioClient = null;
    const message = error instanceof Error ? error.message : 'Personio restore failed';
    connectionsState.personio.isConnected = false;
    connectionsState.personio.error = message;
    logger.error('Personio restore failed', error);
  }
}

export function getPersonioClient(): PersonioClient | null {
  return personioClient;
}

export function isAnyServiceConnected(): boolean {
  return (
    connectionsState.moco.isConnected ||
    isJiraConnected() ||
    connectionsState.outlook.isConnected ||
    connectionsState.personio.isConnected
  );
}

export function hasAnyServiceConfigured(): boolean {
  return hasConfiguredServices;
}

export async function reauthenticateOutlook(): Promise<void> {
  const config = await getStorageItemAsync<OutlookConnectionConfig>(STORAGE_KEYS.OUTLOOK_CONFIG);
  if (!config) return;

  connectionsState.outlook.isConnecting = true;
  connectionsState.outlook.error = null;
  startOAuthFlow(config);
}
