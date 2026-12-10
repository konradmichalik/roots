import { getMonthStart, today } from '../utils/date-helpers';

/** The running month changes all the time, closed months only through late corrections. */
export const CURRENT_MONTH_TTL_MS = 5 * 60 * 1000;
export const PAST_MONTH_TTL_MS = 24 * 60 * 60 * 1000;

export function isMonthCacheFresh(
  monthStart: string,
  lastFetched: number,
  now: number = Date.now(),
  todayStr: string = today()
): boolean {
  const ttl = monthStart >= getMonthStart(todayStr) ? CURRENT_MONTH_TTL_MS : PAST_MONTH_TTL_MS;
  return now - lastFetched < ttl;
}
