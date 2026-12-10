import {
  EXPORT_SCHEMA_VERSION,
  EXPORT_APP_SLUG,
  EXPORT_DISPLAY_NAME,
  type ExportAppointment,
  type ExportPayload,
  type ExportSerializerInput,
  type ExportView
} from './types';

const END_OF_DAY_HOUR = 18;
const WARN_WITHIN_MS = 10 * 60_000;

function formatHoursDE(value: number): string {
  return value.toFixed(1).replace('.', ',');
}

function formatSignedHoursDE(value: number): string {
  const sign = value < 0 ? '-' : '+';
  return `${sign}${formatHoursDE(Math.abs(value))}`;
}

function formatDaysDE(value: number): string {
  return Number.isInteger(value) ? String(value) : formatHoursDE(value);
}

function buildTodayView(today: { actual: number; required: number }, now: Date): ExportView {
  const progress = today.required > 0 ? Math.min(1, today.actual / today.required) : undefined;
  const dayIsOver = now.getHours() >= END_OF_DAY_HOUR;
  const targetUnmet = today.actual < today.required;

  return {
    id: 'today',
    label: 'Heute',
    value: `${formatHoursDE(today.actual)}h`,
    detail: `von ${formatHoursDE(today.required)}h`,
    ...(progress !== undefined ? { progress } : {}),
    state: dayIsOver && targetUnmet ? 'warn' : 'ok'
  };
}

function buildWeekView(week: { actual: number; required: number }): ExportView {
  const balance = week.actual - week.required;

  return {
    id: 'week',
    label: 'Woche',
    value: `${formatSignedHoursDE(balance)}h`,
    detail: `${formatHoursDE(week.actual)} / ${formatHoursDE(week.required)}h`,
    state: balance < -1 ? 'warn' : 'ok'
  };
}

function buildGapsView(gaps: { count: number; hours: number }): ExportView {
  return {
    id: 'gaps',
    label: 'Offen',
    value: String(gaps.count),
    detail: `${formatHoursDE(gaps.hours)}h unbebucht`,
    state: gaps.count > 0 ? 'warn' : 'ok'
  };
}

function buildAbsenceView(remainingDays: number): ExportView {
  return {
    id: 'absence',
    label: 'Urlaub',
    value: formatDaysDE(remainingDays),
    detail: 'Tage rest',
    state: 'ok'
  };
}

function formatClockTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatCountdown(msUntilStart: number): string {
  const totalMinutes = Math.ceil(msUntilStart / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `in ${hours}h ${minutes}m` : `in ${minutes}m`;
}

function buildNoAppointmentView(id: string, label: string): ExportView {
  return { id, label, value: 'Keine', detail: 'heute', state: 'ok' };
}

function buildNextAppointmentView(appointment: ExportAppointment, now: Date): ExportView {
  const msUntilStart = appointment.start.getTime() - now.getTime();
  const started = msUntilStart <= 0;
  const state = started ? 'critical' : msUntilStart <= WARN_WITHIN_MS ? 'warn' : 'ok';

  return {
    id: 'next',
    label: 'Termin',
    value: formatClockTime(appointment.start),
    detail: started ? 'läuft' : formatCountdown(msUntilStart),
    state
  };
}

function buildAfterAppointmentView(appointment: ExportAppointment, now: Date): ExportView {
  const msUntilStart = appointment.start.getTime() - now.getTime();

  return {
    id: 'after',
    label: 'Danach',
    value: formatClockTime(appointment.start),
    detail: msUntilStart <= 0 ? 'läuft' : formatCountdown(msUntilStart),
    state: 'ok'
  };
}

function buildAppointmentViews(appointments: ExportAppointment[], now: Date): ExportView[] {
  const upcoming = appointments.filter((a) => a.end.getTime() > now.getTime());
  const [next, after] = upcoming;

  return [
    next ? buildNextAppointmentView(next, now) : buildNoAppointmentView('next', 'Termin'),
    after ? buildAfterAppointmentView(after, now) : buildNoAppointmentView('after', 'Danach')
  ];
}

export function buildExportPayload(input: ExportSerializerInput): ExportPayload | null {
  const views: ExportView[] = [];

  if (input.mocoConnected) {
    if (input.today) views.push(buildTodayView(input.today, input.now));
    if (input.week) views.push(buildWeekView(input.week));
    if (input.gaps) views.push(buildGapsView(input.gaps));
  }

  if (input.vacationRemainingDays !== undefined) {
    views.push(buildAbsenceView(input.vacationRemainingDays));
  }

  if (input.appointments) {
    views.push(...buildAppointmentViews(input.appointments, input.now));
  }

  if (views.length === 0) return null;

  return {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    app: EXPORT_APP_SLUG,
    displayName: EXPORT_DISPLAY_NAME,
    updatedAt: input.now.toISOString(),
    ttlSeconds: input.ttlSeconds,
    views
  };
}
