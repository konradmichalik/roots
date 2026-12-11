import { describe, it, expect } from 'vitest';
import { getSecretSpec, mergeSecrets, secretAccounts, splitSecrets } from './credentials';
import { STORAGE_KEYS } from './storage';

const MOCO = { domain: 'acme', apiKey: 'moco-secret' };
const JIRA = [
  {
    id: 'a',
    label: 'Cloud',
    baseUrl: 'https://a.atlassian.net',
    credentials: { type: 'cloud', email: 'x@example.com', apiToken: 'token-a' }
  },
  { id: 'b', label: 'Server', baseUrl: 'https://jira.example.com', credentials: { type: 'server' } }
];

describe('secret specs', () => {
  it('only reference real storage keys', () => {
    const keys = Object.values(STORAGE_KEYS) as string[];
    for (const key of [
      'moco-config',
      'personio-config',
      'personio-token',
      'outlook-tokens',
      'jira-configs'
    ]) {
      expect(keys).toContain(key);
      expect(getSecretSpec(key)).toBeDefined();
    }
  });

  it('leaves ordinary keys alone', () => {
    expect(getSecretSpec('theme')).toBeUndefined();
    expect(getSecretSpec('outlook-config')).toBeUndefined();
  });
});

describe('splitSecrets', () => {
  it('moves named fields out of a config', () => {
    expect(splitSecrets('moco-config', MOCO)).toEqual({
      publicValue: { domain: 'acme' },
      secrets: { 'moco-config': { apiKey: 'moco-secret' } }
    });
  });

  it('moves a whole value out and leaves nothing public', () => {
    const tokens = { accessToken: 'a', refreshToken: 'r', expiresAt: 1, scope: 's' };

    expect(splitSecrets('outlook-tokens', tokens)).toEqual({
      publicValue: undefined,
      secrets: { 'outlook-tokens': tokens }
    });
  });

  it('moves the credentials of every list item into its own account', () => {
    const { publicValue, secrets } = splitSecrets('jira-configs', JIRA);

    expect(publicValue).toEqual([
      { id: 'a', label: 'Cloud', baseUrl: 'https://a.atlassian.net' },
      { id: 'b', label: 'Server', baseUrl: 'https://jira.example.com' }
    ]);
    expect(secrets).toEqual({
      'jira-configs:a': JIRA[0].credentials,
      'jira-configs:b': JIRA[1].credentials
    });
  });

  it('does not mutate its input', () => {
    const input = structuredClone(JIRA);
    splitSecrets('jira-configs', input);

    expect(input).toEqual(JIRA);
  });

  it('passes a config without secret fields through unchanged', () => {
    expect(splitSecrets('moco-config', { domain: 'acme' })).toEqual({
      publicValue: { domain: 'acme' },
      secrets: {}
    });
  });
});

describe('mergeSecrets', () => {
  it('puts fields back into a config', () => {
    expect(
      mergeSecrets('moco-config', { domain: 'acme' }, { 'moco-config': { apiKey: 'k' } })
    ).toEqual({ domain: 'acme', apiKey: 'k' });
  });

  it('returns null when the secret is missing', () => {
    expect(mergeSecrets('moco-config', { domain: 'acme' }, {})).toBeNull();
    expect(mergeSecrets('jira-configs', undefined, {})).toBeNull();
    expect(mergeSecrets('outlook-tokens', undefined, {})).toBeNull();
  });

  it('returns a whole value as stored', () => {
    const tokens = { accessToken: 'a' };

    expect(mergeSecrets('outlook-tokens', undefined, { 'outlook-tokens': tokens })).toEqual(tokens);
  });

  it('restores list items and drops those whose credentials are gone', () => {
    const { publicValue, secrets } = splitSecrets('jira-configs', JIRA);
    const { 'jira-configs:b': _removed, ...onlyA } = secrets;

    expect(mergeSecrets('jira-configs', publicValue, secrets)).toEqual(JIRA);
    expect(mergeSecrets('jira-configs', publicValue, onlyA)).toEqual([JIRA[0]]);
  });

  it('round-trips every kind', () => {
    for (const [key, value] of [
      ['moco-config', MOCO],
      ['personio-config', { clientId: 'c', clientSecret: 's', email: 'e' }],
      ['personio-token', { token: 't', expiresAt: 1 }],
      ['jira-configs', JIRA]
    ] as const) {
      const { publicValue, secrets } = splitSecrets(key, value);

      expect(mergeSecrets(key, publicValue, secrets)).toEqual(value);
    }
  });
});

describe('secretAccounts', () => {
  it('names one account per key or list item', () => {
    expect(secretAccounts('moco-config', undefined)).toEqual(['moco-config']);
    expect(secretAccounts('outlook-tokens', undefined)).toEqual(['outlook-tokens']);
    expect(secretAccounts('jira-configs', [{ id: 'a' }, { id: 'b' }])).toEqual([
      'jira-configs:a',
      'jira-configs:b'
    ]);
    expect(secretAccounts('jira-configs', undefined)).toEqual([]);
  });
});
