import type { MSGraphEvent } from '../../services/outlook/types';
import type { ExportAppointment } from './types';

/**
 * Reduces calendar events to start and end instants. Titles never leave this function.
 * Graph wall times are read as local time, like everywhere else in the app.
 */
export function toExportAppointments(events: MSGraphEvent[]): ExportAppointment[] {
  return events
    .filter((event) => !event.isAllDay)
    .map((event) => ({
      start: new Date(event.start.dateTime),
      end: new Date(event.end.dateTime)
    }))
    .filter(({ start, end }) => !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()))
    .sort((a, b) => a.start.getTime() - b.start.getTime());
}
