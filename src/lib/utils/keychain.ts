import type { SecretBackend } from './secret-storage';

// Builds other than macOS reject every call (see src-tauri/Cargo.toml), and the caller then
// keeps the value in settings.json.
async function invokeKeychain<T>(command: string, args: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(command, args);
}

export const keychainBackend: SecretBackend = {
  get: (account) => invokeKeychain<string | null>('secret_get', { account }),
  set: (account, value) => invokeKeychain<void>('secret_set', { account, value }),
  delete: (account) => invokeKeychain<void>('secret_delete', { account })
};
