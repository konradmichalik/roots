import { describe, it, expect, beforeEach } from 'vitest';
import {
  readSecretBacked,
  removeSecretBacked,
  writeSecretBacked,
  type KeyValueStore,
  type SecretBackend
} from './secret-storage';

class FakeStore implements KeyValueStore {
  data = new Map<string, unknown>();
  saves = 0;
  async get<T>(key: string) {
    return this.data.get(key) as T | undefined;
  }
  async set(key: string, value: unknown) {
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string) {
    this.data.delete(key);
  }
  async save() {
    this.saves++;
  }
}

class FakeBackend implements SecretBackend {
  items = new Map<string, string>();
  failing = false;
  failingDeletes = false;
  async get(account: string) {
    await Promise.resolve();
    if (this.failing) throw new Error('keychain locked');
    return this.items.get(account) ?? null;
  }
  async set(account: string, value: string) {
    await Promise.resolve();
    if (this.failing) throw new Error('keychain locked');
    this.items.set(account, value);
  }
  async delete(account: string) {
    await Promise.resolve();
    if (this.failing || this.failingDeletes) throw new Error('keychain locked');
    this.items.delete(account);
  }
}

const KEY = 'moco-config';
const FULL = 'roots:moco-config';
const MOCO = { domain: 'acme', apiKey: 'moco-secret' };

let store: FakeStore;
let backend: FakeBackend;
const ctx = (key = KEY) => ({ key, fullKey: `roots:${key}`, store, backend });

beforeEach(() => {
  store = new FakeStore();
  backend = new FakeBackend();
});

describe('writeSecretBacked', () => {
  it('keeps the secret out of the store and puts it in the keychain', async () => {
    await writeSecretBacked(ctx(), MOCO);

    expect(store.data.get(FULL)).toEqual({ domain: 'acme' });
    expect(JSON.parse(backend.items.get('moco-config')!)).toEqual({ apiKey: 'moco-secret' });
    expect(JSON.stringify([...store.data])).not.toContain('moco-secret');
    expect(store.saves).toBe(1);
  });

  it('keeps nothing in the store for a whole-value secret', async () => {
    await writeSecretBacked(ctx('outlook-tokens'), { accessToken: 'a', refreshToken: 'r' });

    expect(store.data.has('roots:outlook-tokens')).toBe(false);
    expect(backend.items.has('outlook-tokens')).toBe(true);
  });

  it('falls back to the store when the keychain is unavailable, so nothing is lost', async () => {
    backend.failing = true;

    await writeSecretBacked(ctx(), MOCO);

    expect(store.data.get(FULL)).toEqual(MOCO);
  });

  it('removes keychain items of list entries that no longer exist', async () => {
    const entry = (id: string) => ({ id, label: id, credentials: { token: id } });
    await writeSecretBacked(ctx('jira-configs'), [entry('a'), entry('b')]);

    await writeSecretBacked(ctx('jira-configs'), [entry('a')]);

    expect([...backend.items.keys()].sort()).toEqual(['jira-configs:a']);
  });
});

describe('writeSecretBacked robustness', () => {
  const entry = (id: string) => ({ id, label: id, credentials: { token: id } });

  it('keeps secrets out of the store when only the cleanup of a removed item fails', async () => {
    await writeSecretBacked(ctx('jira-configs'), [entry('a'), entry('b')]);
    backend.failingDeletes = true;

    await writeSecretBacked(ctx('jira-configs'), [entry('a')]);

    expect(JSON.stringify([...store.data])).not.toContain('token');
    expect(store.data.get('roots:jira-configs')).toEqual([{ id: 'a', label: 'a' }]);
  });

  // The first value takes longer to reach the keychain, so unordered writes would finish reversed.
  function slowFirstWrite() {
    const set = backend.set.bind(backend);
    backend.set = async (account, value) => {
      if (value.includes('"A"')) await new Promise((resolve) => setTimeout(resolve, 5));
      return set(account, value);
    };
  }

  it('applies overlapping writes of one key in order without falling back to plaintext', async () => {
    slowFirstWrite();

    await Promise.all([
      writeSecretBacked(ctx('outlook-tokens'), { accessToken: 'A' }),
      writeSecretBacked(ctx('outlook-tokens'), { accessToken: 'B' })
    ]);

    expect(store.data.has('roots:outlook-tokens')).toBe(false);
    expect(JSON.parse(backend.items.get('outlook-tokens')!)).toEqual({ accessToken: 'B' });
  });

  it('does not let a late write undo a removal that was requested after it', async () => {
    slowFirstWrite();

    await Promise.all([
      writeSecretBacked(ctx('outlook-tokens'), { accessToken: 'A' }),
      removeSecretBacked(ctx('outlook-tokens'))
    ]);

    expect(backend.items.has('outlook-tokens')).toBe(false);
  });
});

describe('readSecretBacked', () => {
  it('returns the merged value', async () => {
    await writeSecretBacked(ctx(), MOCO);

    expect(await readSecretBacked(ctx())).toEqual(MOCO);
  });

  it('migrates a legacy plaintext value into the keychain and cleans the store', async () => {
    store.data.set(FULL, MOCO);

    expect(await readSecretBacked(ctx())).toEqual(MOCO);

    expect(store.data.get(FULL)).toEqual({ domain: 'acme' });
    expect(JSON.parse(backend.items.get('moco-config')!)).toEqual({ apiKey: 'moco-secret' });
  });

  it('leaves the plaintext value in place when the migration cannot reach the keychain', async () => {
    store.data.set(FULL, MOCO);
    backend.failing = true;

    expect(await readSecretBacked(ctx())).toEqual(MOCO);
    expect(store.data.get(FULL)).toEqual(MOCO);
  });

  it('migrates a value that only exists in localStorage', async () => {
    const result = await readSecretBacked(ctx(), () => MOCO);

    expect(result).toEqual(MOCO);
    expect(store.data.get(FULL)).toEqual({ domain: 'acme' });
    expect(backend.items.has('moco-config')).toBe(true);
  });

  it('returns null when nothing is stored anywhere', async () => {
    expect(await readSecretBacked(ctx())).toBeNull();
    expect(await readSecretBacked(ctx('outlook-tokens'))).toBeNull();
    expect(await readSecretBacked(ctx('jira-configs'))).toBeNull();
  });

  it('migrates legacy plaintext of every shape', async () => {
    const jira = [{ id: 'a', label: 'a', credentials: { token: 't' } }];
    store.data.set('roots:jira-configs', jira);
    store.data.set('roots:personio-token', { token: 'p', expiresAt: 1 });

    expect(await readSecretBacked(ctx('jira-configs'))).toEqual(jira);
    expect(await readSecretBacked(ctx('personio-token'))).toEqual({ token: 'p', expiresAt: 1 });

    expect(JSON.stringify([...store.data])).not.toContain('"token"');
    expect([...backend.items.keys()].sort()).toEqual(['jira-configs:a', 'personio-token']);
  });

  it('migrates a value from localStorage even when the keychain cannot be reached', async () => {
    backend.failing = true;

    expect(await readSecretBacked(ctx('outlook-tokens'), () => ({ accessToken: 'L' }))).toEqual({
      accessToken: 'L'
    });
    expect(store.data.get('roots:outlook-tokens')).toEqual({ accessToken: 'L' });
  });

  it('ignores a corrupted keychain item and keeps the other entries', async () => {
    const entry = (id: string) => ({ id, label: id, credentials: { token: id } });
    await writeSecretBacked(ctx('jira-configs'), [entry('a'), entry('b')]);
    backend.items.set('jira-configs:a', '{not json');

    expect(await readSecretBacked(ctx('jira-configs'))).toEqual([entry('b')]);
  });

  it('returns null when the keychain item is gone but the public part remains', async () => {
    await writeSecretBacked(ctx(), MOCO);
    backend.items.clear();

    expect(await readSecretBacked(ctx())).toBeNull();
  });

  it('returns null instead of throwing when the keychain cannot be read', async () => {
    await writeSecretBacked(ctx(), MOCO);
    backend.failing = true;

    expect(await readSecretBacked(ctx())).toBeNull();
  });
});

describe('removeSecretBacked', () => {
  it('deletes the store entry and every keychain item', async () => {
    const entry = (id: string) => ({ id, label: id, credentials: { token: id } });
    await writeSecretBacked(ctx('jira-configs'), [entry('a'), entry('b')]);

    await removeSecretBacked(ctx('jira-configs'));

    expect(store.data.has('roots:jira-configs')).toBe(false);
    expect(backend.items.size).toBe(0);
  });

  it('still clears the store when the keychain is unavailable', async () => {
    await writeSecretBacked(ctx(), MOCO);
    backend.failing = true;

    await removeSecretBacked(ctx());

    expect(store.data.has(FULL)).toBe(false);
  });
});
