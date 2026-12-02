/**
 * Unit coverage for nextBusinessDayWindow (Meeting Agenda Builder arc Phase 2,
 * Task E + the next-day refinement). Locks the business-day window contract:
 *   - start = 00:00 ET of the NEXT business day (NOT `now`) — the current day is
 *     never prepped; agendas are always a full business-day ahead.
 *   - end   = 00:00 ET of the day AFTER the next business day (exclusive).
 *   - Net: the window is EXACTLY the next business day (one calendar day).
 *   - Mon–Thu → tomorrow; Fri/Sat/Sun → Monday (Fri→Mon case).
 *   - DST-correct: the 00:00 ET boundaries land at the right UTC instants in both
 *     EDT (summer, UTC-4) and EST (winter, UTC-5).
 */

import { describe, expect, it } from 'vitest';

import { nextBusinessDayWindow } from './business-day-window';

const TZ = 'America/New_York';
const DAY_MS = 24 * 60 * 60 * 1000;

/** Format an instant as `YYYY-MM-DD, HH:MM:SS` wall-clock in America/New_York. */
function fmtEt(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));
}

describe('nextBusinessDayWindow', () => {
  it('Monday tick → window is all of Tuesday (Tue 00:00 → Wed 00:00 ET), excludes today', () => {
    // 2026-06-22 is a Monday; 09:00 EDT = 13:00 UTC.
    const now = new Date('2026-06-22T13:00:00Z');
    const w = nextBusinessDayWindow(now, TZ);

    // Window NO LONGER starts at `now` — it starts at the next business day's midnight.
    expect(w.startMs).toBeGreaterThan(now.getTime());
    expect(fmtEt(w.startMs)).toBe('2026-06-23, 00:00:00'); // Tuesday 00:00 ET
    expect(w.nextBusinessDate).toBe('2026-06-23'); // Tuesday
    expect(w.spansWeekend).toBe(false);
    expect(fmtEt(w.endMs)).toBe('2026-06-24, 00:00:00'); // Wednesday 00:00 ET
    // Exactly one calendar day (24h in summer, no DST transition here).
    expect(w.endMs - w.startMs).toBe(DAY_MS);
  });

  it('Thursday tick → window is all of Friday (Fri 00:00 → Sat 00:00 ET)', () => {
    // 2026-06-25 is a Thursday.
    const now = new Date('2026-06-25T13:00:00Z');
    const w = nextBusinessDayWindow(now, TZ);

    expect(fmtEt(w.startMs)).toBe('2026-06-26, 00:00:00'); // Friday 00:00 ET
    expect(w.nextBusinessDate).toBe('2026-06-26'); // Friday
    expect(w.spansWeekend).toBe(false);
    expect(fmtEt(w.endMs)).toBe('2026-06-27, 00:00:00'); // Saturday 00:00 ET
  });

  it('Friday tick → window is all of MONDAY (Mon 00:00 → Tue 00:00 ET), skips the weekend', () => {
    // 2026-06-26 is a Friday; 06:00 EDT = 10:00 UTC (the primary-tick hour).
    const now = new Date('2026-06-26T10:00:00Z');
    const w = nextBusinessDayWindow(now, TZ);

    expect(fmtEt(w.startMs)).toBe('2026-06-29, 00:00:00'); // Monday 00:00 ET (not Saturday)
    expect(w.nextBusinessDate).toBe('2026-06-29'); // Monday (skips Sat+Sun)
    expect(w.spansWeekend).toBe(true);
    expect(fmtEt(w.endMs)).toBe('2026-06-30, 00:00:00'); // Tuesday 00:00 ET
    expect(w.endMs - w.startMs).toBe(DAY_MS); // just Monday, not the whole weekend
  });

  it('Friday MIDDAY safety tick → same Monday window', () => {
    // 2026-06-26 Friday; 12:00 EDT = 16:00 UTC (the safety-tick hour).
    const now = new Date('2026-06-26T16:00:00Z');
    const w = nextBusinessDayWindow(now, TZ);
    expect(fmtEt(w.startMs)).toBe('2026-06-29, 00:00:00');
    expect(w.nextBusinessDate).toBe('2026-06-29');
    expect(fmtEt(w.endMs)).toBe('2026-06-30, 00:00:00');
  });

  it('Saturday tick → next business day Monday (Mon 00:00 → Tue 00:00 ET)', () => {
    const now = new Date('2026-06-27T16:00:00Z'); // Saturday
    const w = nextBusinessDayWindow(now, TZ);
    expect(fmtEt(w.startMs)).toBe('2026-06-29, 00:00:00');
    expect(w.nextBusinessDate).toBe('2026-06-29'); // Monday
    expect(w.spansWeekend).toBe(true);
    expect(fmtEt(w.endMs)).toBe('2026-06-30, 00:00:00');
  });

  it('Sunday tick → next business day Monday (Mon 00:00 → Tue 00:00 ET)', () => {
    const now = new Date('2026-06-28T16:00:00Z'); // Sunday
    const w = nextBusinessDayWindow(now, TZ);
    expect(fmtEt(w.startMs)).toBe('2026-06-29, 00:00:00');
    expect(w.nextBusinessDate).toBe('2026-06-29'); // Monday
    expect(w.spansWeekend).toBe(true);
    expect(fmtEt(w.endMs)).toBe('2026-06-30, 00:00:00');
  });

  it('is DST-correct in winter — Tuesday 00:00 EST start lands at 05:00 UTC (offset -5)', () => {
    // 2026-01-05 is a Monday; January = EST (UTC-5).
    const now = new Date('2026-01-05T14:00:00Z'); // 09:00 EST
    const w = nextBusinessDayWindow(now, TZ);

    expect(w.nextBusinessDate).toBe('2026-01-06'); // Tuesday
    expect(fmtEt(w.startMs)).toBe('2026-01-06, 00:00:00'); // Tuesday 00:00 EST
    expect(fmtEt(w.endMs)).toBe('2026-01-07, 00:00:00'); // Wednesday 00:00 EST
    // 00:00 EST == 05:00 UTC — proves the offset differs from the summer -4 case.
    expect(new Date(w.startMs).toISOString()).toBe('2026-01-06T05:00:00.000Z');
    expect(new Date(w.endMs).toISOString()).toBe('2026-01-07T05:00:00.000Z');
  });

  it('is DST-correct in summer — Tuesday 00:00 EDT start lands at 04:00 UTC (offset -4)', () => {
    const now = new Date('2026-06-22T13:00:00Z'); // Monday, EDT
    const w = nextBusinessDayWindow(now, TZ);
    expect(new Date(w.startMs).toISOString()).toBe('2026-06-23T04:00:00.000Z'); // Tue 00:00 EDT
    expect(new Date(w.endMs).toISOString()).toBe('2026-06-24T04:00:00.000Z'); // Wed 00:00 EDT
  });
});
