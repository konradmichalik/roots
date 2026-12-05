import { describe, expect, it } from 'vitest';
import { CURRENT_MONTH_TTL_MS, PAST_MONTH_TTL_MS, isMonthCacheFresh } from './monthCacheFreshness';

const NOW = 1_800_000_000_000;
const TODAY = '2026-12-05';

describe('isMonthCacheFresh', () => {
  it('keeps the current month fresh for five minutes', () => {
    expect(isMonthCacheFresh('2026-12-01', NOW - CURRENT_MONTH_TTL_MS + 1, NOW, TODAY)).toBe(true);
    expect(isMonthCacheFresh('2026-12-01', NOW - CURRENT_MONTH_TTL_MS, NOW, TODAY)).toBe(false);
  });

  it('keeps past months fresh for a day', () => {
    expect(isMonthCacheFresh('2026-11-01', NOW - CURRENT_MONTH_TTL_MS, NOW, TODAY)).toBe(true);
    expect(isMonthCacheFresh('2026-11-01', NOW - PAST_MONTH_TTL_MS, NOW, TODAY)).toBe(false);
  });

  it('treats future months like the current one', () => {
    expect(isMonthCacheFresh('2027-01-01', NOW - CURRENT_MONTH_TTL_MS, NOW, TODAY)).toBe(false);
  });
});
