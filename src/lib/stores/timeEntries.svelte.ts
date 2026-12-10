import type {
  UnifiedTimeEntry,
  DayOverview,
  MocoCreateActivity,
  MocoUpdateActivity,
  JiraCreateWorklog,
  JiraUpdateWorklog,
  JiraCreateWorklogPayload,
  JiraUpdateWorklogPayload
} from '../types';
import {
  getMocoClient,
  getJiraClient,
  getOutlookClient,
  getConnectedJiraIds,
  isJiraConnected
} from './connections.svelte';
import { connectionsState } from './connections.svelte';
import { hoursToSeconds } from '../utils/time-format';
import { logger } from '../utils/logger';
import { anonymizeEntriesIfDemoMode, isDemoMode } from '../utils/demo-data';
import { toast } from './toast.svelte';
import { rulesState } from './rules.svelte';
import { syncDay, executeSyncCandidates } from './ruleSync.svelte';
import { today } from '../utils/date-helpers';
import {
  mapMocoActivity,
  mapJiraWorklog,
  mapOutlookEvent,
  buildJiraTimestamp
} from './timeEntriesMappers';
import {
  monthCacheState,
  updateMonthCacheForDay,
  refreshMonthCacheForDate,
  buildDayOverview
} from './timeEntriesCache.svelte';

// Re-export everything from sub-modules so consumers don't need to change imports
export {
  monthCacheState,
  initializeTimeEntries,
  fetchMonthCache,
  invalidateMonthCache,
  clearAllMonthCache,
  getCachedMonthCount,
  refreshMonthCacheForDate,
  getCachedEntriesForDate,
  getCachedDayOverview,
  getCachedDatesWithData,
  hasCachedDataForDate,
  getLoggedHoursForTask,
  getOpenHoursDays
} from './timeEntriesCache.svelte';

// ---------------------------------------------------------------------------
// Live day entries (Moco + Jira + Outlook — fetched per day)
// ---------------------------------------------------------------------------
export const timeEntriesState = $state({
  mocoActivities: [] as UnifiedTimeEntry[],
  jiraWorklogs: [] as UnifiedTimeEntry[],
  outlookEvents: [] as UnifiedTimeEntry[],
  loading: {
    moco: false,
    jira: false,
    outlook: false
  },
  errors: {
    moco: null as string | null,
    jira: null as string | null,
    outlook: null as string | null
  },
  lastFetched: null as string | null,
  fetchedDate: null as string | null
});

// ---------------------------------------------------------------------------
// Live day fetch (Moco + Jira + Outlook)
// ---------------------------------------------------------------------------
// The live state holds exactly one day, so only the most recent request may write to it.
// `dayRequest` identifies that request; results of superseded requests are dropped.
let dayRequest: { id: number; date: string; promise: Promise<void> } | null = null;
let dayRequestCounter = 0;

type IsCurrent = () => boolean;

export function fetchDayEntries(date: string): Promise<void> {
  if (timeEntriesState.fetchedDate === date && timeEntriesState.lastFetched) {
    return Promise.resolve();
  }
  // Same day already loading (e.g. onMount and the date $effect on startup): share the request.
  if (dayRequest?.date === date) return dayRequest.promise;

  return startDayRequest(date);
}

/**
 * Force re-fetch all sources for the given date (bypasses cache check and in-flight request,
 * since a running request may predate the change that triggered the refresh).
 */
export function refreshDayEntries(date: string): Promise<void> {
  return startDayRequest(date);
}

function startDayRequest(date: string): Promise<void> {
  const id = ++dayRequestCounter;
  const isCurrent: IsCurrent = () => dayRequest?.id === id;
  const promise = loadDayEntries(date, isCurrent).finally(() => {
    if (isCurrent()) dayRequest = null;
  });
  dayRequest = { id, date, promise };
  return promise;
}

async function loadDayEntries(date: string, isCurrent: IsCurrent): Promise<void> {
  const fetches: Promise<void>[] = [];

  if (connectionsState.moco.isConnected) {
    fetches.push(fetchMocoEntries(date, isCurrent));
  }

  if (isJiraConnected()) {
    fetches.push(fetchAllJiraEntries(date, isCurrent));
  }

  if (connectionsState.outlook.isConnected) {
    fetches.push(fetchOutlookEntries(date, isCurrent));
  }

  await Promise.allSettled(fetches);
  if (!isCurrent()) return;

  timeEntriesState.lastFetched = new Date().toISOString();
  timeEntriesState.fetchedDate = date;

  // Auto-sync: only for today, only if all fetches succeeded
  const hasErrors =
    timeEntriesState.errors.moco || timeEntriesState.errors.jira || timeEntriesState.errors.outlook;
  if (
    !hasErrors &&
    date === today() &&
    !isDemoMode() &&
    connectionsState.moco.isConnected &&
    rulesState.rules.some((r) => r.enabled && r.autoSync)
  ) {
    runAutoSync(date);
  }
}

/**
 * Refresh several days after a batch change. Only the selected day lives in the live state;
 * every other day is refreshed in the month cache without touching it.
 */
export async function refreshDays(dates: string[], selectedDate: string): Promise<void> {
  await Promise.allSettled(
    dates.map((date) => (date === selectedDate ? refreshDayEntries(date) : refreshCachedDay(date)))
  );
}

async function refreshCachedDay(date: string): Promise<void> {
  const client = getMocoClient();
  if (!client) return;
  const activities = await client.getActivities(date, date);
  updateMonthCacheForDay(date, anonymizeEntriesIfDemoMode(activities.map(mapMocoActivity)));
}

// ---------------------------------------------------------------------------
// Auto-Sync (Rules with autoSync=true, today only)
// ---------------------------------------------------------------------------
let autoSyncRunning = false;

async function runAutoSync(date: string): Promise<void> {
  if (autoSyncRunning) return;
  autoSyncRunning = true;

  try {
    const preview = await syncDay(date, { autoOnly: true });

    if (preview.pending.length === 0) return;

    const result = await executeSyncCandidates(preview.pending, true);

    if (result.created.length > 0) {
      toast.success(
        `${result.created.length} ${result.created.length === 1 ? 'entry' : 'entries'} auto-synced via Rules`
      );
    }
    if (result.failed.length > 0) {
      toast.error(
        `${result.failed.length} auto-sync ${result.failed.length === 1 ? 'entry' : 'entries'} failed`
      );
    }
  } catch (error) {
    logger.error('Auto-sync failed', error);
  } finally {
    autoSyncRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Individual source fetchers (write to live state)
// ---------------------------------------------------------------------------
async function fetchMocoEntries(date: string, isCurrent: IsCurrent): Promise<void> {
  const client = getMocoClient();
  if (!client) return;

  timeEntriesState.loading.moco = true;
  timeEntriesState.errors.moco = null;

  try {
    const activities = await client.getActivities(date, date);
    const mappedEntries = anonymizeEntriesIfDemoMode(activities.map(mapMocoActivity));

    // Valid for this day no matter which request is current
    updateMonthCacheForDay(date, mappedEntries);

    if (!isCurrent()) return;
    timeEntriesState.mocoActivities = mappedEntries;
    logger.store('timeEntries', `Loaded ${activities.length} Moco activities`);
  } catch (error) {
    logger.error('Failed to fetch Moco activities', error);
    if (!isCurrent()) return;
    timeEntriesState.errors.moco =
      error instanceof Error ? error.message : 'Failed to fetch Moco activities';
  } finally {
    if (isCurrent()) timeEntriesState.loading.moco = false;
  }
}

async function fetchAllJiraEntries(date: string, isCurrent: IsCurrent): Promise<void> {
  const connectionIds = getConnectedJiraIds();
  if (connectionIds.length === 0) return;

  timeEntriesState.loading.jira = true;
  timeEntriesState.errors.jira = null;

  try {
    const results = await Promise.allSettled(
      connectionIds.map(async (connId) => {
        const client = getJiraClient(connId);
        if (!client) return [];
        const worklogs = await client.getWorklogsForRange(date, date);
        return worklogs.map((w) => mapJiraWorklog(w, client, connId));
      })
    );
    if (!isCurrent()) return;

    const allWorklogs: UnifiedTimeEntry[] = [];
    const errors: string[] = [];

    for (const result of results) {
      if (result.status === 'fulfilled') {
        allWorklogs.push(...result.value);
      } else {
        const message = result.reason instanceof Error ? result.reason.message : 'Fetch failed';
        errors.push(message);
      }
    }

    timeEntriesState.jiraWorklogs = anonymizeEntriesIfDemoMode(allWorklogs);

    if (errors.length > 0) {
      timeEntriesState.errors.jira = errors.join('; ');
    }

    logger.store(
      'timeEntries',
      `Loaded ${allWorklogs.length} Jira worklogs from ${connectionIds.length} connections`
    );
  } catch (error) {
    logger.error('Failed to fetch Jira worklogs', error);
    if (!isCurrent()) return;
    timeEntriesState.errors.jira =
      error instanceof Error ? error.message : 'Failed to fetch Jira worklogs';
  } finally {
    if (isCurrent()) timeEntriesState.loading.jira = false;
  }
}

async function fetchOutlookEntries(date: string, isCurrent: IsCurrent): Promise<void> {
  const client = getOutlookClient();
  if (!client) return;

  timeEntriesState.loading.outlook = true;
  timeEntriesState.errors.outlook = null;

  try {
    const events = await client.getCalendarEvents(date, date);
    if (!isCurrent()) return;
    timeEntriesState.outlookEvents = anonymizeEntriesIfDemoMode(events.map(mapOutlookEvent));
    logger.store('timeEntries', `Loaded ${events.length} Outlook events`);
  } catch (error) {
    logger.error('Failed to fetch Outlook events', error);
    if (!isCurrent()) return;
    timeEntriesState.errors.outlook =
      error instanceof Error ? error.message : 'Failed to fetch Outlook events';
  } finally {
    if (isCurrent()) timeEntriesState.loading.outlook = false;
  }
}

// ---------------------------------------------------------------------------
// Moco activity mutations
// ---------------------------------------------------------------------------
export async function createMocoActivity(data: MocoCreateActivity): Promise<boolean> {
  const client = getMocoClient();
  if (!client) return false;

  try {
    await client.createActivity(data);
    logger.store('timeEntries', 'Created Moco activity', { date: data.date });

    await Promise.allSettled([refreshDayEntries(data.date), refreshMonthCacheForDate(data.date)]);
    toast.success('Entry created');
    return true;
  } catch (error) {
    logger.error('Failed to create Moco activity', error);
    toast.error('Failed to create entry');
    return false;
  }
}

export async function updateMocoActivity(
  id: number,
  data: MocoUpdateActivity,
  date: string
): Promise<boolean> {
  const client = getMocoClient();
  if (!client) return false;

  try {
    await client.updateActivity(id, data);
    logger.store('timeEntries', `Updated Moco activity ${id}`);

    await Promise.allSettled([refreshDayEntries(date), refreshMonthCacheForDate(date)]);
    toast.success('Entry updated');
    return true;
  } catch (error) {
    logger.error(`Failed to update Moco activity ${id}`, error);
    toast.error('Failed to update entry');
    return false;
  }
}

export async function deleteMocoActivity(id: number, date: string): Promise<boolean> {
  const client = getMocoClient();
  if (!client) return false;

  try {
    await client.deleteActivity(id);
    logger.store('timeEntries', `Deleted Moco activity ${id}`);

    await Promise.allSettled([refreshDayEntries(date), refreshMonthCacheForDate(date)]);
    toast.success('Entry deleted');
    return true;
  } catch (error) {
    logger.error(`Failed to delete Moco activity ${id}`, error);
    toast.error('Failed to delete entry');
    return false;
  }
}

// ---------------------------------------------------------------------------
// Jira worklog mutations
// ---------------------------------------------------------------------------
export async function createJiraWorklog(
  data: JiraCreateWorklog,
  connectionId?: string
): Promise<boolean> {
  const client = getJiraClient(connectionId);
  if (!client) {
    toast.error('Jira not connected');
    return false;
  }

  try {
    const payload: JiraCreateWorklogPayload = {
      timeSpentSeconds: hoursToSeconds(data.hours),
      started: buildJiraTimestamp(data.date, data.startTime),
      comment: data.comment
    };

    await client.createWorklog(data.issueKey, payload);
    logger.store('timeEntries', 'Created Jira worklog', { issueKey: data.issueKey });

    await refreshDayEntries(data.date);
    toast.success('Jira worklog created');
    return true;
  } catch (error) {
    logger.error('Failed to create Jira worklog', error);
    const message = error instanceof Error ? error.message : 'Failed to create worklog';
    toast.error(message);
    return false;
  }
}

export async function updateJiraWorklog(
  issueKey: string,
  worklogId: string,
  data: JiraUpdateWorklog,
  date: string,
  originalDate?: string,
  connectionId?: string
): Promise<boolean> {
  const client = getJiraClient(connectionId);
  if (!client) {
    toast.error('Jira not connected');
    return false;
  }

  try {
    const payload: JiraUpdateWorklogPayload = {};

    if (data.hours !== undefined) {
      payload.timeSpentSeconds = hoursToSeconds(data.hours);
    }
    if (data.startTime !== undefined) {
      payload.started = buildJiraTimestamp(date, data.startTime);
    } else if (originalDate && date !== originalDate) {
      payload.started = buildJiraTimestamp(date);
    }
    if (data.comment !== undefined) {
      payload.comment = data.comment;
    }

    await client.updateWorklog(issueKey, worklogId, payload);
    logger.store('timeEntries', `Updated Jira worklog ${worklogId}`);

    await refreshDayEntries(date);
    if (originalDate && date !== originalDate) {
      await refreshDayEntries(originalDate);
    }
    toast.success('Jira worklog updated');
    return true;
  } catch (error) {
    logger.error(`Failed to update Jira worklog ${worklogId}`, error);
    const message = error instanceof Error ? error.message : 'Failed to update worklog';
    toast.error(message);
    return false;
  }
}

export async function deleteJiraWorklog(
  issueKey: string,
  worklogId: string,
  date: string,
  connectionId?: string
): Promise<boolean> {
  const client = getJiraClient(connectionId);
  if (!client) {
    toast.error('Jira not connected');
    return false;
  }

  try {
    await client.deleteWorklog(issueKey, worklogId);
    logger.store('timeEntries', `Deleted Jira worklog ${worklogId}`);

    await refreshDayEntries(date);
    toast.success('Jira worklog deleted');
    return true;
  } catch (error) {
    logger.error(`Failed to delete Jira worklog ${worklogId}`, error);
    const message = error instanceof Error ? error.message : 'Failed to delete worklog';
    toast.error(message);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Selectors: Day data (all from live state)
// ---------------------------------------------------------------------------
export function getEntriesForDate(date: string): {
  moco: UnifiedTimeEntry[];
  jira: UnifiedTimeEntry[];
  outlook: UnifiedTimeEntry[];
} {
  return {
    moco: timeEntriesState.mocoActivities.filter((e) => e.date === date),
    jira: timeEntriesState.jiraWorklogs.filter((e) => e.date === date),
    outlook: timeEntriesState.outlookEvents.filter((e) => e.date === date)
  };
}

export function getDayOverview(date: string): DayOverview {
  const entries = getEntriesForDate(date);
  return buildDayOverview(date, entries);
}

// ---------------------------------------------------------------------------
// Status helpers
// ---------------------------------------------------------------------------
export function isAnyLoading(): boolean {
  return (
    monthCacheState.loading ||
    timeEntriesState.loading.moco ||
    timeEntriesState.loading.jira ||
    timeEntriesState.loading.outlook
  );
}

export function hasAnyError(): boolean {
  return !!(
    timeEntriesState.errors.moco ||
    timeEntriesState.errors.jira ||
    timeEntriesState.errors.outlook
  );
}
