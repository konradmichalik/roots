import { describe, it, expect } from 'vitest';
import { toExportAppointments } from './appointments';
import type { MSGraphEvent } from '../../services/outlook/types';

function event(
  overrides: Partial<Omit<MSGraphEvent, 'start' | 'end'>> & { start: string; end: string }
): MSGraphEvent {
  const { start, end, ...rest } = overrides;
  return {
    id: 'id',
    subject: 'Confidential board meeting',
    start: { dateTime: start, timeZone: 'Europe/Berlin' },
    end: { dateTime: end, timeZone: 'Europe/Berlin' },
    isAllDay: false,
    showAs: 'busy',
    responseStatus: { response: 'accepted', time: '' },
    organizer: { emailAddress: { name: 'Jane Doe', address: 'jane@example.com' } },
    attendees: [],
    isOnlineMeeting: false,
    webLink: '',
    ...rest
  };
}

describe('toExportAppointments', () => {
  it('maps events to start and end instants only', () => {
    const result = toExportAppointments([
      event({ start: '2026-12-10T14:30:00.0000000', end: '2026-12-10T15:00:00.0000000' })
    ]);

    expect(result).toEqual([
      {
        start: new Date(2026, 11, 10, 14, 30),
        end: new Date(2026, 11, 10, 15, 0)
      }
    ]);
  });

  it('never carries titles, organizers or links', () => {
    const result = toExportAppointments([
      event({ start: '2026-12-10T14:30:00', end: '2026-12-10T15:00:00' })
    ]);

    expect(Object.keys(result[0]).sort()).toEqual(['end', 'start']);
  });

  it('drops all-day events', () => {
    const result = toExportAppointments([
      event({ start: '2026-12-10T00:00:00', end: '2026-12-11T00:00:00', isAllDay: true })
    ]);

    expect(result).toEqual([]);
  });

  it('sorts by start time', () => {
    const result = toExportAppointments([
      event({ id: 'b', start: '2026-12-10T16:00:00', end: '2026-12-10T17:00:00' }),
      event({ id: 'a', start: '2026-12-10T09:00:00', end: '2026-12-10T10:00:00' })
    ]);

    expect(result.map((a) => a.start)).toEqual([
      new Date(2026, 11, 10, 9, 0),
      new Date(2026, 11, 10, 16, 0)
    ]);
  });

  it('drops events with unparsable times', () => {
    const result = toExportAppointments([event({ start: 'garbage', end: 'garbage' })]);

    expect(result).toEqual([]);
  });
});
