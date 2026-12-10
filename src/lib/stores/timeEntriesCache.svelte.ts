import type { UnifiedTimeEntry, DayOverview, MocoMetadata } from '../types';
import { getMocoClient } from './connections.svelte';
import { connectionsState } from './connections.svelte';
import { settingsState } from './settings.svelte';
import { getAbsenceForDate, fetchPersonioAbsences, fetchMocoHolidays } from './absences.svelte';
import { fetchPresences, getPresenceForDate } from './presences.svelte';
import {
  isWeekend,
  isToday as checkIsToday,
  getDayOfWeekIndex,
  getMonthStart,
  getMonthEnd,
  getMonthWorkingDays,
  today
} from '../utils/date-helpers';
import { getStorageItemAsync, setStorageItemAsync, STORAGE_KEYS } from '../utils/storage';
import { logger } from '../utils/logger';
import { isDemoMode, anonymizeEntriesIfDemoMode } from '../utils/demo-data';
import { mapMocoActivity } from './timeEntriesMappers';
import { isMonthCacheFresh } from './monthCacheFreshness';

// ---------------------------------------------------------------------------
// Month cache state (Moco activities only — for calendar + stats)
// ---------------------------------------------------------------------------
interface MonthCacheEntry {
  mocoEntries: UnifiedTimeEntry[];
  lastFetched: number;
}

export const monthCacheState = $state({
  cache: {} as Record<string, MonthCacheEntry>,
  loading: false,
  loadedMonth: null as string | null
});

// ---------------------------------------------------------------------------
// Initialization (loads persisted cache from storage)
// ---------------------------------------------------------------------------
export async function initializeTimeEntries(): Promise<void> {
  const persistedCache = await getStorageItemAsync<Record<string, MonthCacheEntry>>(
    STORAGE_KEYS.MONTH_CACHE
  );
  if (persistedCache) {
    monthCacheState.cache = persistedCache;
    logger.store('timeEntries', `Loaded ${Object.keys(persistedCache).length} months from cache`);
  }
  logger.store('timeEntries', 'Initialized');
}

// ---------------------------------------------------------------------------
// Cache persistence
// ---------------------------------------------------------------------------
function persistMonthCache(): void {
  if (isDemoMode()) return;
  void setStorageItemAsync(STORAGE_KEYS.MONTH_CACHE, monthCacheState.cache);
}

// ---------------------------------------------------------------------------
// Month cache fetch (Moco + Presences only)
// ---------------------------------------------------------------------------
export async function fetchMonthCache(from: string, to: string): Promise<void> {
  // Always fetch presences (has its own TTL cache - important for today's data)
  if (connectionsState.moco.isConnected) {
    fetchPresences(from, to).catch((error) => {
      logger.error('Failed to fetch presences', error);
    });
  }

  // Fetch Personio absences for this month (fire-and-forget)
  fetchPersonioAbsences(from, to).catch((error) => {
    logger.error('Failed to fetch Personio absences', error);
  });

  // Fetch Moco holidays (from schedules) for this month (fire-and-forget)
  fetchMocoHolidays(from, to).catch((error) => {
    logger.error('Failed to fetch Moco holidays', error);
  });

  const monthKey = from;
  const cached = monthCacheState.cache[monthKey];

  // Fresh cache: nothing to do. Demo data is never revalidated against the real API.
  if (cached && (isDemoMode() || isMonthCacheFresh(monthKey, cached.lastFetched))) return;

  // A stale entry stays visible while it is refetched, so only a first load shows the spinner.
  if (!cached) monthCacheState.loading = true;

  try {
    const mocoEntries = await loadMonthMocoEntries(from, to);
    // A failed fetch must not be cached: keep the previous entry (if any) and retry next time.
    if (mocoEntries === null) return;

    monthCacheState.cache = {
      ...monthCacheState.cache,
      [monthKey]: { mocoEntries, lastFetched: Date.now() }
    };
    monthCacheState.loadedMonth = monthKey;
    persistMonthCache();
    logger.store('timeEntries', `Month cache loaded for ${from} to ${to}`);
  } finally {
    monthCacheState.loading = false;
  }
}

/** Returns the month's Moco entries, an empty list without a Moco connection, or null on error. */
async function loadMonthMocoEntries(from: string, to: string): Promise<UnifiedTimeEntry[] | null> {
  const client = connectionsState.moco.isConnected ? getMocoClient() : null;
  if (!client) return [];

  try {
    const activities = await client.getActivities(from, to);
    return anonymizeEntriesIfDemoMode(activities.map(mapMocoActivity));
  } catch (error) {
    logger.error(`Month cache: Failed to fetch Moco entries for ${from}`, error);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Moco-only month fetch (no presences/absences side effects)
// Used by yearStats to backfill past months without triggering unrelated fetches.
// ---------------------------------------------------------------------------
export async function fetchMonthMocoOnly(monthStart: string): Promise<void> {
  const cached = monthCacheState.cache[monthStart];
  if (cached && (isDemoMode() || isMonthCacheFresh(monthStart, cached.lastFetched))) return;
  if (!connectionsState.moco.isConnected) return;

  const mocoEntries = await loadMonthMocoEntries(monthStart, getMonthEnd(monthStart));
  if (mocoEntries === null) return;

  monthCacheState.cache = {
    ...monthCacheState.cache,
    [monthStart]: { mocoEntries, lastFetched: Date.now() }
  };
  persistMonthCache();
}

// ---------------------------------------------------------------------------
// Cache invalidation
// ---------------------------------------------------------------------------
export function invalidateMonthCache(monthStart: string): void {
  const { [monthStart]: _, ...rest } = monthCacheState.cache;
  monthCacheState.cache = rest;
  persistMonthCache();
}

export function clearAllMonthCache(): void {
  monthCacheState.cache = {};
  monthCacheState.loadedMonth = null;
  persistMonthCache();
  logger.store('timeEntries', 'Cleared all month cache');
}

export function getCachedMonthCount(): number {
  return Object.keys(monthCacheState.cache).length;
}

// ---------------------------------------------------------------------------
// Day-level cache updates
// ---------------------------------------------------------------------------

/**
 * Update month cache with fresh entries for a specific day.
 * Replaces all entries for that day while keeping other days intact.
 */
export function updateMonthCacheForDay(date: string, entries: UnifiedTimeEntry[]): void {
  const monthKey = getMonthStart(date);
  const cached = monthCacheState.cache[monthKey];
  if (!cached) return;

  const otherDaysEntries = cached.mocoEntries.filter((e) => e.date !== date);
  const updatedEntries = [...otherDaysEntries, ...entries];

  monthCacheState.cache = {
    ...monthCacheState.cache,
    [monthKey]: {
      ...cached,
      mocoEntries: updatedEntries
    }
  };
  persistMonthCache();
  logger.store('timeEntries', `Updated month cache for ${date}`);
}

/**
 * Ensure the month cache for a date exists and is not older than its TTL.
 * The day itself is kept current by the day-level fetch via updateMonthCacheForDay.
 */
export async function refreshMonthCacheForDate(date: string): Promise<void> {
  const monthStart = getMonthStart(date);
  const monthEnd = getMonthEnd(date);
  await fetchMonthCache(monthStart, monthEnd);
}

// ---------------------------------------------------------------------------
// Cache selectors
// ---------------------------------------------------------------------------
export function getCachedEntriesForDate(
  date: string,
  monthStart: string
): {
  moco: UnifiedTimeEntry[];
  jira: UnifiedTimeEntry[];
  outlook: UnifiedTimeEntry[];
} {
  const cached = monthCacheState.cache[monthStart];
  return {
    moco: cached ? cached.mocoEntries.filter((e) => e.date === date) : [],
    jira: [],
    outlook: []
  };
}

export function getCachedDayOverview(date: string, monthStart: string): DayOverview {
  const entries = getCachedEntriesForDate(date, monthStart);
  return buildDayOverview(date, entries);
}

export function getCachedDatesWithData(monthStart: string): string[] {
  const cached = monthCacheState.cache[monthStart];
  if (!cached) return [];

  const datesWithData = new Set<string>();
  for (const entry of cached.mocoEntries) {
    datesWithData.add(entry.date);
  }
  return Array.from(datesWithData);
}

export function hasCachedDataForDate(date: string, monthStart: string): boolean {
  const cached = monthCacheState.cache[monthStart];
  if (!cached) return false;

  if (cached.mocoEntries.some((e) => e.date === date)) return true;
  if (getPresenceForDate(date)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Open hours (days with unbooked presence time)
// ---------------------------------------------------------------------------
export function getOpenHoursDays(): Array<{ date: string; overview: DayOverview }> {
  const todayStr = today();
  const result: Array<{ date: string; overview: DayOverview }> = [];
  for (const cachedMonthStart of Object.keys(monthCacheState.cache)) {
    const workingDays = getMonthWorkingDays(cachedMonthStart).filter((d) => d < todayStr);
    for (const date of workingDays) {
      if (!hasCachedDataForDate(date, cachedMonthStart)) continue;
      const overview = getCachedDayOverview(date, cachedMonthStart);
      if (!overview.presence || overview.presence.to === null) continue;
      if (overview.presenceBalance !== undefined && overview.presenceBalance < -0.01) {
        result.push({ date, overview });
      }
    }
  }
  return result.sort(
    (a, b) => (a.overview.presenceBalance ?? 0) - (b.overview.presenceBalance ?? 0)
  );
}

// ---------------------------------------------------------------------------
// Task budget helpers
// ---------------------------------------------------------------------------

/**
 * Get total logged hours for a specific task across all cached months.
 */
export function getLoggedHoursForTask(taskId: number): number {
  let total = 0;
  for (const month of Object.values(monthCacheState.cache)) {
    for (const entry of month.mocoEntries) {
      const meta = entry.metadata as MocoMetadata;
      if (meta.taskId === taskId) {
        total += entry.hours;
      }
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// Shared day overview builder (used by live + cache selectors)
// ---------------------------------------------------------------------------
export function buildDayOverview(
  date: string,
  entries: { moco: UnifiedTimeEntry[]; jira: UnifiedTimeEntry[]; outlook: UnifiedTimeEntry[] }
): DayOverview {
  const mocoTotal = entries.moco.reduce((sum, e) => sum + e.hours, 0);
  const jiraTotal = entries.jira.reduce((sum, e) => sum + e.hours, 0);
  const outlookTotal = entries.outlook.reduce((sum, e) => sum + e.hours, 0);

  const dayIndex = getDayOfWeekIndex(date);
  const configuredHours = settingsState.weekdayHours[dayIndex] ?? 8;

  const presence = getPresenceForDate(date);
  const baseTargetHours = configuredHours;

  // Reduce required hours for manual absences
  const manualAbsence = getAbsenceForDate(date);
  const absenceReduction = manualAbsence
    ? manualAbsence.halfDay
      ? baseTargetHours / 2
      : baseTargetHours
    : 0;
  const requiredHours = Math.max(0, baseTargetHours - absenceReduction);

  // Calculate presence balance (how much of presence time is booked)
  const presenceBalance = presence ? mocoTotal - presence.hours : undefined;

  return {
    date,
    dayOfWeek: dayIndex,
    isWeekend: isWeekend(date),
    isToday: checkIsToday(date),
    requiredHours,
    presence: presence ?? undefined,
    manualAbsence,
    entries,
    totals: {
      moco: mocoTotal,
      jira: jiraTotal,
      outlook: outlookTotal,
      actual: mocoTotal
    },
    balance: mocoTotal - requiredHours,
    presenceBalance
  };
}
