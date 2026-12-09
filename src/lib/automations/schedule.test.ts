import { describe, expect, it } from 'vitest';
import { isTimeBasedAutomationDue } from './schedule';

describe('isTimeBasedAutomationDue', () => {
  it('fires daily HH:mm in timezone when within window and not yet run today', () => {
    // 09:15 IST = 03:45 UTC
    const now = new Date('2026-12-09T03:45:00.000Z');
    expect(isTimeBasedAutomationDue('09:00', null, now, 'Asia/Kolkata')).toBe(true);
    // Already ran earlier today
    expect(
      isTimeBasedAutomationDue('09:00', '2026-12-09T03:35:00.000Z', now, 'Asia/Kolkata'),
    ).toBe(false);
    // Too early (08:45 IST = 03:15 UTC)
    expect(
      isTimeBasedAutomationDue('09:00', null, new Date('2026-12-09T03:15:00.000Z'), 'Asia/Kolkata'),
    ).toBe(false);
  });

  it('evaluates 5-field cron expressions and deduplicates same minute', () => {
    const now = new Date('2026-12-09T09:00:30.000Z'); // Wed 09:00 UTC
    expect(isTimeBasedAutomationDue('0 9 * * 1-5', null, now, 'UTC')).toBe(true);
    expect(isTimeBasedAutomationDue('0 9 * * 0', null, now, 'UTC')).toBe(false);
    expect(
      isTimeBasedAutomationDue('0 9 * * 1-5', '2026-12-09T09:00:05.000Z', now, 'UTC'),
    ).toBe(false);
  });
});
