import { untrack } from 'svelte';
import { isTauri } from '../utils/storage';
import { logger } from '../utils/logger';
import { settingsState } from './settings.svelte';
import { connectionsState } from './connections.svelte';
import { monthCacheState } from './timeEntriesCache.svelte';
import { absencesState } from './absences.svelte';
import { presencesState } from './presences.svelte';
import { autoRefreshState } from './autoRefresh.svelte';
import { collectExportInput, getExportTtlSeconds } from './export/collector';
import {
  todayAppointmentsState,
  refreshTodayAppointments,
  clearTodayAppointments
} from './todayAppointments.svelte';
import { buildExportPayload } from './export/serializer';

const DEBOUNCE_MS = 500;
const REWRITE_INTERVAL_MS = 60_000;
let debounceTimer: ReturnType<typeof setTimeout> | undefined;
let disposeExportWatcher: (() => void) | undefined;
// Chains write/delete calls so a later one can never complete before an earlier one -
// otherwise a slow write could finish after a subsequent delete and recreate the file.
let pendingOperation: Promise<void> = Promise.resolve();

async function writeExportFile(): Promise<void> {
  const payload = buildExportPayload(collectExportInput());
  if (!payload) {
    await deleteExportFile();
    return;
  }

  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('write_export_file', { contents: JSON.stringify(payload) });
  } catch (error) {
    logger.error('Failed to write export file', error);
  }
}

async function deleteExportFile(): Promise<void> {
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('delete_export_file');
  } catch (error) {
    logger.error('Failed to delete export file', error);
  }
}

function scheduleExportSync(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    const enabled = settingsState.exportDataForExternalApps;
    pendingOperation = pendingOperation.then(() =>
      enabled ? writeExportFile() : deleteExportFile()
    );
  }, DEBOUNCE_MS);
}

export function initializeExportWatcher(): void {
  if (!isTauri()) return;
  if (disposeExportWatcher) return;

  disposeExportWatcher = $effect.root(() => {
    $effect(() => {
      void settingsState.exportDataForExternalApps;
      void connectionsState.moco.isConnected;
      void connectionsState.personio.isConnected;
      void monthCacheState.cache;
      void settingsState.weekdayHours;
      void presencesState.cache;
      void absencesState.absences;
      void absencesState.personioAbsences;
      void absencesState.absenceBalances;
      void absencesState.yearVacationDaysTaken;
      void autoRefreshState.interval;
      void connectionsState.outlook.isConnected;
      void todayAppointmentsState.appointments;
      scheduleExportSync();
    });

    $effect(() => {
      if (!settingsState.exportDataForExternalApps || !connectionsState.outlook.isConnected) {
        clearTodayAppointments();
        return;
      }

      untrack(() => void refreshTodayAppointments());
      const refreshTimer = setInterval(
        () => void refreshTodayAppointments(),
        getExportTtlSeconds() * 1000
      );
      // Countdown and state are derived from the clock, so they need a rewrite between the
      // slower calendar fetches, otherwise "warn" and "critical" arrive up to an hour late.
      const rewriteTimer = setInterval(scheduleExportSync, REWRITE_INTERVAL_MS);
      return () => {
        clearInterval(refreshTimer);
        clearInterval(rewriteTimer);
      };
    });
  });

  logger.store('export', 'Watcher initialized');
}

export function cleanupExportWatcher(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }
  if (disposeExportWatcher) {
    disposeExportWatcher();
    disposeExportWatcher = undefined;
  }
}
