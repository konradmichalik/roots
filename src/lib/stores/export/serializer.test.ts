import { describe, it, expect } from 'vitest';
import { buildExportPayload } from './serializer';
import type { ExportSerializerInput } from './types';

// Built from local wall-clock components (not a UTC ISO string) so this stays
// deterministic regardless of the machine's timezone — the implementation's
// end-of-day check reads local hours via getHours().
const NOW = new Date(2026, 8, 2, 14, 12, 3);

function baseInput(overrides: Partial<ExportSerializerInput> = {}): ExportSerializerInput {
  return {
    now: NOW,
    ttlSeconds: 300,
    mocoConnected: false,
    ...overrides
  };
}

describe('buildExportPayload', () => {
  it('returns null when nothing is connected (empty state)', () => {
    expect(buildExportPayload(baseInput())).toBeNull();
  });

  it('returns null when Moco is connected but no day/week/gaps data was supplied', () => {
    expect(buildExportPayload(baseInput({ mocoConnected: true }))).toBeNull();
  });

  it('includes the envelope fields when at least one view exists', () => {
    const payload = buildExportPayload(
      baseInput({ mocoConnected: true, today: { actual: 6.5, required: 8 } })
    );
    expect(payload).toMatchObject({
      schemaVersion: 1,
      app: 'roots',
      displayName: 'Roots',
      updatedAt: NOW.toISOString(),
      ttlSeconds: 300
    });
  });

  it('builds the today view: booked vs target, ok state before end of day', () => {
    const payload = buildExportPayload(
      baseInput({ mocoConnected: true, today: { actual: 6.5, required: 8 } })
    );
    const view = payload!.views.find((v) => v.id === 'today');
    expect(view).toEqual({
      id: 'today',
      label: 'Heute',
      value: '6,5h',
      detail: 'von 8,0h',
      progress: 6.5 / 8,
      state: 'ok'
    });
  });

  it('marks today as warn when the day is over (>= 18:00 local) and target is unmet', () => {
    const eveningNow = new Date(2026, 8, 2, 18, 30, 0);
    const payload = buildExportPayload(
      baseInput({ now: eveningNow, mocoConnected: true, today: { actual: 6.5, required: 8 } })
    );
    expect(payload!.views.find((v) => v.id === 'today')!.state).toBe('warn');
  });

  it('clamps today progress to 1 when overbooked', () => {
    const payload = buildExportPayload(
      baseInput({ mocoConnected: true, today: { actual: 9, required: 8 } })
    );
    expect(payload!.views.find((v) => v.id === 'today')!.progress).toBe(1);
  });

  it('builds the week view: signed balance, raw actual/required detail, no progress', () => {
    const payload = buildExportPayload(
      baseInput({ mocoConnected: true, week: { actual: 32.5, required: 31.3 } })
    );
    expect(payload!.views.find((v) => v.id === 'week')).toEqual({
      id: 'week',
      label: 'Woche',
      value: '+1,2h',
      detail: '32,5 / 31,3h',
      state: 'ok'
    });
  });

  it('marks week as warn on a negative balance below one hour', () => {
    const payload = buildExportPayload(
      baseInput({ mocoConnected: true, week: { actual: 28, required: 31.3 } })
    );
    const view = payload!.views.find((v) => v.id === 'week')!;
    expect(view.value).toBe('-3,3h');
    expect(view.state).toBe('warn');
  });

  it('builds the gaps view: count as value, summed hours as detail, warn above zero', () => {
    const payload = buildExportPayload(
      baseInput({ mocoConnected: true, gaps: { count: 2, hours: 1.5 } })
    );
    expect(payload!.views.find((v) => v.id === 'gaps')).toEqual({
      id: 'gaps',
      label: 'Offen',
      value: '2',
      detail: '1,5h unbebucht',
      state: 'warn'
    });
  });

  it('marks gaps as ok when there are none', () => {
    const payload = buildExportPayload(
      baseInput({ mocoConnected: true, gaps: { count: 0, hours: 0 } })
    );
    expect(payload!.views.find((v) => v.id === 'gaps')!.state).toBe('ok');
  });

  it('builds the absence view from vacation days remaining, always ok', () => {
    const payload = buildExportPayload(baseInput({ vacationRemainingDays: 12 }));
    expect(payload!.views.find((v) => v.id === 'absence')).toEqual({
      id: 'absence',
      label: 'Urlaub',
      value: '12',
      detail: 'Tage rest',
      state: 'ok'
    });
  });

  it('omits the absence view when vacationRemainingDays is undefined (Personio not connected, or no vacation balance found)', () => {
    const payload = buildExportPayload(
      baseInput({ mocoConnected: true, today: { actual: 1, required: 8 } })
    );
    expect(payload!.views.find((v) => v.id === 'absence')).toBeUndefined();
  });

  it('does not include today/week/gaps views when Moco is not connected, even if data was passed', () => {
    const payload = buildExportPayload(
      baseInput({
        mocoConnected: false,
        today: { actual: 6.5, required: 8 },
        vacationRemainingDays: 12
      })
    );
    expect(payload!.views.map((v) => v.id)).toEqual(['absence']);
  });
});

describe('buildExportPayload appointments', () => {
  const at = (hours: number, minutes: number) => new Date(2026, 8, 2, hours, minutes, 0);
  const appt = (start: Date, minutes = 30) => ({
    start,
    end: new Date(start.getTime() + minutes * 60_000)
  });

  it('omits the appointment views when no appointment data is available', () => {
    const payload = buildExportPayload(
      baseInput({ mocoConnected: true, today: { actual: 1, required: 8 } })
    );

    expect(payload?.views.map((v) => v.id)).toEqual(['today']);
  });

  it('emits a payload when only appointments are available', () => {
    const payload = buildExportPayload(baseInput({ appointments: [appt(at(14, 30))] }));

    expect(payload?.views.map((v) => v.id)).toEqual(['next', 'after']);
  });

  it('shows the start time and countdown of the next appointment', () => {
    const payload = buildExportPayload(baseInput({ appointments: [appt(at(14, 30))] }));

    expect(payload?.views[0]).toEqual({
      id: 'next',
      label: 'Termin',
      value: '14:30',
      detail: 'in 18m',
      state: 'ok'
    });
  });

  it('formats countdowns of an hour or more', () => {
    const payload = buildExportPayload(baseInput({ appointments: [appt(at(15, 27))] }));

    expect(payload?.views[0].detail).toBe('in 1h 15m');
  });

  it('stays ok at exactly 10 minutes plus one second and warns from 10 minutes', () => {
    const justOver = buildExportPayload(
      baseInput({ appointments: [appt(new Date(NOW.getTime() + 10 * 60_000 + 1000))] })
    );
    const atTen = buildExportPayload(
      baseInput({ appointments: [appt(new Date(NOW.getTime() + 10 * 60_000))] })
    );

    expect(justOver?.views[0].state).toBe('ok');
    expect(atTen?.views[0].state).toBe('warn');
  });

  it('turns critical once the appointment has started and is still running', () => {
    const payload = buildExportPayload(baseInput({ appointments: [appt(at(14, 0), 60)] }));

    expect(payload?.views[0]).toMatchObject({ value: '14:00', detail: 'läuft', state: 'critical' });
  });

  it('skips appointments that have already ended', () => {
    const payload = buildExportPayload(
      baseInput({ appointments: [appt(at(13, 0), 30), appt(at(15, 0))] })
    );

    expect(payload?.views[0].value).toBe('15:00');
  });

  it('reports the following appointment as ok', () => {
    const payload = buildExportPayload(
      baseInput({ appointments: [appt(at(14, 20)), appt(at(16, 0))] })
    );

    expect(payload?.views[1]).toEqual({
      id: 'after',
      label: 'Danach',
      value: '16:00',
      detail: 'in 1h 48m',
      state: 'ok'
    });
  });

  it('emits both views with an explicit empty value when no appointment is left today', () => {
    const payload = buildExportPayload(baseInput({ appointments: [] }));

    expect(payload?.views).toEqual([
      { id: 'next', label: 'Termin', value: 'Keine', detail: 'heute', state: 'ok' },
      { id: 'after', label: 'Danach', value: 'Keine', detail: 'heute', state: 'ok' }
    ]);
  });

  it('reports an already started following appointment as running instead of a negative countdown', () => {
    const payload = buildExportPayload(
      baseInput({ appointments: [appt(at(14, 0), 60), appt(at(14, 5), 60)] })
    );

    expect(payload?.views[1]).toMatchObject({ id: 'after', value: '14:05', detail: 'läuft' });
  });

  it('reports no following appointment when only one is left', () => {
    const payload = buildExportPayload(baseInput({ appointments: [appt(at(14, 30))] }));

    expect(payload?.views[1]).toMatchObject({ id: 'after', value: 'Keine' });
  });

  it('appends the appointment views after the existing views', () => {
    const payload = buildExportPayload(
      baseInput({
        mocoConnected: true,
        today: { actual: 1, required: 8 },
        vacationRemainingDays: 5,
        appointments: [appt(at(14, 30))]
      })
    );

    expect(payload?.views.map((v) => v.id)).toEqual(['today', 'absence', 'next', 'after']);
  });
});
