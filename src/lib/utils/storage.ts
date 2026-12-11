import { logger } from './logger';
import { getSecretSpec } from './credentials';
import { keychainBackend } from './keychain';
import {
  readSecretBacked,
  removeSecretBacked,
  writeSecretBacked,
  type SecretContext
} from './secret-storage';

const STORAGE_PREFIX = 'roots:';

export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI__' in window;
}

type TauriStore = import('@tauri-apps/plugin-store').Store;

// Settings live in settings.json, credentials in the macOS Keychain (see isSecretKey). Bulky, frequently rewritten cache data goes
// to its own file, because every save rewrites the whole file it belongs to.
const SETTINGS_STORE_FILE = 'settings.json';
const CACHE_STORE_FILE = 'cache.json';

const tauriStores = new Map<string, Promise<TauriStore>>();

function getTauriStore(file: string = SETTINGS_STORE_FILE): Promise<TauriStore> {
  let store = tauriStores.get(file);
  if (!store) {
    store = (async () => {
      const { load } = await import('@tauri-apps/plugin-store');
      return load(file, { defaults: {} });
    })();
    tauriStores.set(file, store);
  }
  return store;
}

export const STORAGE_KEYS = {
  CONNECTIONS: 'connections',
  THEME: 'theme',
  DATE_NAV_VIEW: 'date-nav-view',
  SETTINGS: 'settings',
  MOCO_CONFIG: 'moco-config',
  JIRA_CONFIG: 'jira-config',
  JIRA_CONFIGS: 'jira-configs',
  OUTLOOK_CONFIG: 'outlook-config',
  OUTLOOK_TOKENS: 'outlook-tokens',
  ABSENCES: 'absences',
  FAVORITES: 'favorites',
  AUTO_REFRESH: 'auto-refresh',
  TIMER: 'timer',
  DRAFTS: 'drafts',
  MONTH_CACHE: 'month-cache',
  PRESENCES_CACHE: 'presences-cache',
  RECENT_PAIRS: 'recent-pairs',
  PERSONIO_CONFIG: 'personio-config',
  PERSONIO_TOKEN: 'personio-token',
  MORNING_GREETING: 'morning-greeting',
  RULES: 'rules',
  SYNC_RECORDS: 'sync-records',
  RULES_MIGRATED: 'rules-migrated',
  DISMISSED_EVENTS: 'dismissed-events'
} as const;

type StorageKey = (typeof STORAGE_KEYS)[keyof typeof STORAGE_KEYS];

// Keys that represent cached/temporary data (can be cleared)
const CACHE_STORAGE_KEYS: StorageKey[] = [
  STORAGE_KEYS.MONTH_CACHE,
  STORAGE_KEYS.PRESENCES_CACHE,
  STORAGE_KEYS.RECENT_PAIRS,
  STORAGE_KEYS.DRAFTS
];

function isCacheKey(key: StorageKey): boolean {
  return CACHE_STORAGE_KEYS.includes(key);
}

function getTauriStoreForKey(key: StorageKey): Promise<TauriStore> {
  return getTauriStore(isCacheKey(key) ? CACHE_STORE_FILE : SETTINGS_STORE_FILE);
}

// Credentials live in the macOS Keychain, the rest of the value stays in settings.json.
function isSecretKey(key: StorageKey): boolean {
  return getSecretSpec(key) !== undefined;
}

function secretContext(key: StorageKey, store: TauriStore): SecretContext {
  return { key, fullKey: `${STORAGE_PREFIX}${key}`, store, backend: keychainBackend };
}

/** Move a cache value that an older version stored in settings.json over to cache.json. */
async function migrateCacheValueFromSettings<T>(
  fullKey: string,
  cacheStore: TauriStore
): Promise<T | null> {
  const settingsStore = await getTauriStore(SETTINGS_STORE_FILE);
  const legacyValue = await settingsStore.get<T>(fullKey);
  if (legacyValue === undefined || legacyValue === null) return null;

  await cacheStore.set(fullKey, legacyValue);
  await cacheStore.save();
  await settingsStore.delete(fullKey);
  await settingsStore.save();
  return legacyValue;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

export async function getCacheSize(): Promise<{ bytes: number; formatted: string }> {
  let totalBytes = 0;

  for (const key of CACHE_STORAGE_KEYS) {
    const fullKey = `${STORAGE_PREFIX}${key}`;

    if (isTauri()) {
      try {
        const store = await getTauriStoreForKey(key);
        const value = await store.get(fullKey);
        if (value !== null && value !== undefined) {
          totalBytes += JSON.stringify(value).length * 2; // UTF-16 = 2 bytes per char
        }
      } catch {
        // Ignore errors
      }
    } else {
      const item = localStorage.getItem(fullKey);
      if (item) {
        totalBytes += item.length * 2; // UTF-16 = 2 bytes per char
      }
    }
  }

  return { bytes: totalBytes, formatted: formatBytes(totalBytes) };
}

export async function getStorageItemAsync<T>(key: StorageKey): Promise<T | null> {
  const fullKey = `${STORAGE_PREFIX}${key}`;

  try {
    if (isTauri()) {
      const store = await getTauriStoreForKey(key);

      if (isSecretKey(key)) {
        const secretValue = await readSecretBacked<T>(secretContext(key, store), () =>
          getStorageItem<T>(key)
        );
        if (secretValue !== null) removeStorageItem(key);
        return secretValue;
      }

      const value = await store.get<T>(fullKey);
      if (value !== undefined && value !== null) {
        logger.debug(`Storage (Tauri): loaded "${key}"`);
        return value;
      }

      if (isCacheKey(key)) {
        const migrated = await migrateCacheValueFromSettings<T>(fullKey, store);
        if (migrated !== null) {
          logger.info(`Storage (Tauri): moved "${key}" from settings.json to cache.json`);
          return migrated;
        }
      }

      const localValue = getStorageItem<T>(key);
      if (localValue !== null) {
        await store.set(fullKey, localValue);
        await store.save();
        logger.info(`Storage (Tauri): migrated "${key}" from localStorage`);
        return localValue;
      }

      return null;
    }

    return getStorageItem<T>(key);
  } catch (error) {
    logger.error(`Storage: failed to load "${key}"`, error);
    return null;
  }
}

export async function setStorageItemAsync<T>(key: StorageKey, value: T): Promise<boolean> {
  const fullKey = `${STORAGE_PREFIX}${key}`;

  try {
    if (isTauri()) {
      const store = await getTauriStoreForKey(key);
      if (isSecretKey(key)) {
        await writeSecretBacked(secretContext(key, store), value);
        return true;
      }

      await store.set(fullKey, value);
      await store.save();
      logger.debug(`Storage (Tauri): saved "${key}"`);
      return true;
    }

    return setStorageItem(key, value);
  } catch (error) {
    logger.error(`Storage: failed to save "${key}"`, error);
    return false;
  }
}

export async function removeStorageItemAsync(key: StorageKey): Promise<boolean> {
  const fullKey = `${STORAGE_PREFIX}${key}`;

  try {
    if (isTauri()) {
      const store = await getTauriStoreForKey(key);
      if (isSecretKey(key)) {
        await removeSecretBacked(secretContext(key, store));
        return true;
      }

      await store.delete(fullKey);
      await store.save();
      logger.debug(`Storage (Tauri): removed "${key}"`);
      return true;
    }

    return removeStorageItem(key);
  } catch (error) {
    logger.error(`Storage: failed to remove "${key}"`, error);
    return false;
  }
}

export function saveStorage<T>(key: StorageKey, value: T): void {
  void setStorageItemAsync(key, value);
}

export function removeStorage(key: StorageKey): void {
  void removeStorageItemAsync(key);
}

export function getStorageItem<T>(key: StorageKey): T | null {
  try {
    const fullKey = `${STORAGE_PREFIX}${key}`;
    const item = localStorage.getItem(fullKey);
    if (item === null) return null;
    return JSON.parse(item) as T;
  } catch (error) {
    logger.error(`Storage: failed to load "${key}"`, error);
    return null;
  }
}

export function setStorageItem<T>(key: StorageKey, value: T): boolean {
  try {
    const fullKey = `${STORAGE_PREFIX}${key}`;
    localStorage.setItem(fullKey, JSON.stringify(value));
    return true;
  } catch (error) {
    logger.error(`Storage: failed to save "${key}"`, error);
    return false;
  }
}

export function removeStorageItem(key: StorageKey): boolean {
  try {
    const fullKey = `${STORAGE_PREFIX}${key}`;
    localStorage.removeItem(fullKey);
    return true;
  } catch (error) {
    logger.error(`Storage: failed to remove "${key}"`, error);
    return false;
  }
}

export function clearStorage(): boolean {
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(STORAGE_PREFIX)) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach((key) => localStorage.removeItem(key));
    logger.info(`Storage: cleared ${keysToRemove.length} items`);
    return true;
  } catch (error) {
    logger.error('Storage: failed to clear', error);
    return false;
  }
}
