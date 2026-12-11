import { logger } from './logger';
import { mergeSecrets, secretAccounts, splitSecrets } from './credentials';

export interface SecretBackend {
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<void>;
}

export interface KeyValueStore {
  get<T>(key: string): Promise<T | undefined | null>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  save(): Promise<void>;
}

export interface SecretContext {
  key: string;
  fullKey: string;
  store: KeyValueStore;
  backend: SecretBackend;
}

// Writes and removals are fire-and-forget at the call sites and span several awaits. Running
// them one after another per key keeps a late write from undoing a removal or racing the
// read-back check of another write.
const queues = new Map<string, Promise<unknown>>();

function serialized<T>(fullKey: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(fullKey) ?? Promise.resolve()).then(task, task);
  queues.set(
    fullKey,
    run.catch(() => undefined)
  );
  return run;
}

function hasSecrets(key: string, value: unknown): boolean {
  return Object.keys(splitSecrets(key, value).secrets).length > 0;
}

async function readSecrets(
  backend: SecretBackend,
  accounts: string[]
): Promise<Record<string, unknown>> {
  const entries = await Promise.all(
    accounts.map(async (account) => {
      const raw = await backend.get(account);
      if (raw === null) return [];
      try {
        return [[account, JSON.parse(raw) as unknown]];
      } catch {
        logger.warn(`Keychain item "${account}" is not valid JSON, ignoring it`);
        return [];
      }
    })
  );
  return Object.fromEntries(entries.flat());
}

async function writeUnqueued(ctx: SecretContext, value: unknown): Promise<void> {
  const { key, fullKey, store, backend } = ctx;
  const previous = await store.get<unknown>(fullKey);
  const { publicValue, secrets } = splitSecrets(key, value);

  try {
    for (const [account, secret] of Object.entries(secrets)) {
      const serialized = JSON.stringify(secret);
      await backend.set(account, serialized);
      if ((await backend.get(account)) !== serialized) {
        throw new Error(`Keychain item "${account}" did not read back`);
      }
    }

    if (publicValue === undefined) {
      await store.delete(fullKey);
    } else {
      await store.set(fullKey, publicValue);
    }
  } catch (error) {
    logger.warn(`Keychain unavailable for "${key}", keeping it in settings.json`, error);
    await store.set(fullKey, value);
    await store.save();
    return;
  }
  await store.save();

  // After the value is safe: a failed cleanup only leaves an orphaned item behind.
  const stale = secretAccounts(key, previous).filter((account) => !(account in secrets));
  await Promise.all(
    stale.map((account) =>
      backend.delete(account).catch((error) => {
        logger.warn(`Keychain: failed to delete stale item "${account}"`, error);
      })
    )
  );
}

/**
 * Stores credentials in the keychain and the rest in the store. A keychain that cannot be
 * reached (access denied, unsupported platform) must not lose the credentials, so the whole
 * value stays in the store as before.
 */
export function writeSecretBacked(ctx: SecretContext, value: unknown): Promise<void> {
  return serialized(ctx.fullKey, () => writeUnqueued(ctx, value));
}

export async function readSecretBacked<T>(
  ctx: SecretContext,
  legacyLocal?: () => T | null
): Promise<T | null> {
  const { key, fullKey, store, backend } = ctx;
  const stored = await store.get<unknown>(fullKey);
  const present = stored !== undefined && stored !== null;

  if (present && hasSecrets(key, stored)) {
    // Written by an older version, or the keychain was unreachable last time. Move it now.
    await writeSecretBacked(ctx, stored);
    return stored as T;
  }

  try {
    const secrets = await readSecrets(backend, secretAccounts(key, stored));
    const merged = mergeSecrets(key, stored, secrets);
    if (merged !== null) return merged as T;
  } catch (error) {
    logger.error(`Keychain: failed to read "${key}"`, error);
    // The public part is there but its secrets are not readable, nothing to fall back to.
    if (present) return null;
  }

  const local = legacyLocal?.() ?? null;
  if (local !== null) {
    await writeSecretBacked(ctx, local);
    return local;
  }
  return null;
}

export function removeSecretBacked(ctx: SecretContext): Promise<void> {
  const { key, fullKey, store, backend } = ctx;

  return serialized(fullKey, async () => {
    const stored = await store.get<unknown>(fullKey);

    try {
      await Promise.all(secretAccounts(key, stored).map((account) => backend.delete(account)));
    } catch (error) {
      logger.warn(`Keychain: failed to delete items of "${key}"`, error);
    }

    await store.delete(fullKey);
    await store.save();
  });
}
