import { logger } from '../utils/logger';
import { today } from '../utils/date-helpers';
import { getOutlookClient } from './connections.svelte';
import { toExportAppointments } from './export/appointments';
import type { ExportAppointment } from './export/types';

// Separate from timeEntriesState.outlookEvents, which only holds the day currently on screen.
export const todayAppointmentsState = $state<{ appointments: ExportAppointment[] | null }>({
  appointments: null
});

// Bumped by every refresh and clear, so a response that arrives after a newer request or a
// clear (export switched off, Outlook disconnected) is dropped instead of resurrecting data.
let generation = 0;

export function clearTodayAppointments(): void {
  generation++;
  todayAppointmentsState.appointments = null;
}

export async function refreshTodayAppointments(): Promise<void> {
  const client = getOutlookClient();
  if (!client) {
    clearTodayAppointments();
    return;
  }

  const requestGeneration = ++generation;

  try {
    const date = today();
    const events = await client.getCalendarEvents(date, date);
    if (requestGeneration !== generation) return;
    todayAppointmentsState.appointments = toExportAppointments(events);
  } catch (error) {
    logger.error('Failed to fetch today appointments for export', error);
    if (requestGeneration !== generation) return;
    // Drop the data instead of exporting stale appointments as if they were current.
    clearTodayAppointments();
  }
}
