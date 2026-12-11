---
title: Stores
description: Svelte 5 rune-based state management
---

# Stores

roots uses Svelte 5 rune-based stores instead of the legacy `writable`/`readable` pattern. All stores follow the same structure.

## Store Pattern

```typescript
// 1. Exported $state object
export const fooState = $state<FooState>({ ... })

// 2. Async initializer (called at app startup)
export async function initializeFoo(): Promise<void> {
  const stored = await getStorageItemAsync<...>(STORAGE_KEYS.FOO)
  // hydrate state from storage
}

// 3. Action functions (mutate state + persist)
export function updateFoo(partial: Partial<FooState>): void {
  Object.assign(fooState, partial)
  saveStorage(STORAGE_KEYS.FOO, fooState)
}

// 4. Derived selectors
export const derivedValue = $derived(fooState.items.filter(...))
```

## Key Stores

### connections (`connections.svelte.ts`)

Manages the lifecycle of all service connections. Moco, Outlook and Personio are singletons. Jira uses a **registry pattern** supporting multiple simultaneous connections.

**State:**

```typescript
interface AllConnectionsState {
  moco: ServiceConnectionState
  jiraConnections: JiraConnectionInstance[]  // registry, not singleton
  outlook: ServiceConnectionState
  personio: ServiceConnectionState
}

interface JiraConnectionInstance {
  id: string        // crypto.randomUUID() or 'default' for migrated
  label: string     // user-assigned or auto-derived from URL
  state: ServiceConnectionState
}
```

**Jira functions**: `connectJira(config)`, `disconnectJira(connectionId)`, `reconnectJira(connectionId)`, `isJiraConnected()`, `getConnectedJiraIds()`, `getJiraClient(connectionId?)`, `getJiraBaseUrl(connectionId?)`, `getJiraConnectionState(connectionId)`

**Storage migration**: `migrateJiraSingleToMulti()` converts the old `JIRA_CONFIG` key (single object) to `JIRA_CONFIGS` (array). Runs once at startup, idempotent.

Client instances are stored in module-level `Map`s (not in `$state`) since they're not reactive.

### timeEntries (`timeEntries.svelte.ts`)

Fetches and caches unified time entries.

- **Cache key**: year-month (e.g. `2025-03`)
- **TTL**: 5 minutes
- **Data flow**: API clients → mappers → `UnifiedTimeEntry[]` → store

Mappers normalize Moco activities, Jira worklogs and Outlook events into a common shape.

### settings (`settings.svelte.ts`)

User preferences: weekly hours, theme, display options. Persisted to storage on every change.

### absences (`absences.svelte.ts`)

Absence days from Personio or manually entered. Used to adjust daily target hours to zero on absence days.

### favorites (`favorites.svelte.ts`)

Pinned project/task combinations for quick booking. Supports reordering.

### timer (`timer.svelte.ts`)

Running timer state: project, task, start time, elapsed duration.

## Storage

All stores use `storage.ts` for persistence:

| Platform | Backend | Location |
|----------|---------|----------|
| Tauri | `@tauri-apps/plugin-store` | `settings.json` (settings) and `cache.json` (cached data) in app data dir |
| Tauri on macOS | Keychain via `keyring` | Credentials, one item per key or Jira connection under the service `com.roots.time-overview` |
| Browser | `localStorage` | Browser storage |

`isTauri()` determines the runtime at startup. Keys are prefixed with `roots:` (e.g. `roots:moco_config`). Auto-migration from localStorage to Tauri store happens on first access.

### Credentials

`credentials.ts` lists which fields of a stored value are credentials (`SECRET_SPECS`). On write, `secret-storage.ts` splits them off and stores them in the macOS Keychain through the `secret_get`, `secret_set` and `secret_delete` commands in `src-tauri/src/secrets.rs`. Everything else stays in `settings.json`. On read the two parts are merged again, so stores and forms never see the split. A Jira connection gets its own Keychain item (`jira-configs:<id>`).

A value that an older version stored in plaintext is moved on first read: written to the Keychain, read back, and only then removed from `settings.json`. If the Keychain cannot be reached (other platforms, access denied) the whole value stays in `settings.json`, so no credential is lost. Browser mode keeps using `localStorage`.
