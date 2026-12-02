/**
 * packages/shared/src/business-day-window.ts
 *
 * Meeting Agenda Builder arc — Phase 2 (cadence change, Task E).
 *
 * Pure, timezone-aware helper that computes the agenda-prep window for a cron
 * tick. The meeting-agenda-prep cron now fires on a business-day cadence
 * (`0 6 * * 1-5` primary + `0 12 * * 1-5` safety) instead of every 3 hours, and
 * each tick targets the NEXT business day's external meetings — so the team gets
 * a full business-day of lead time, and the CURRENT day's meetings are NOT
 * prepped on the day-of (they were prepped the prior business day's tick).
 *
 * Window contract (all instants are absolute UTC ms; the wall-clock reasoning is
 * done in `tz`, hardcoded America/New_York by the only caller):
 *
 *   - start = 00:00 `tz` of the NEXT business day (inclusive). The window
 *     deliberately starts at the next day's midnight rather than at `now`, so a
 *     tick NEVER prepares a meeting that happens later today — agendas are always
 *     for the next business day, prepared a full day ahead.
 *   - end   = 00:00 `tz` of the day AFTER the next business day (exclusive).
 *   - Net: the window is EXACTLY the next business day (a single calendar day):
 *       · Mon–Thu → next business day = tomorrow → window = all of tomorrow.
 *       · Fri      → next business day = Monday → window = all of Monday
 *         (skips Sat+Sun — there is no Sat/Sun tick and no weekend client meeting
 *         we prep here; Friday's tick preps Monday a full business-day ahead).
 *       · Sat/Sun  → next business day = Monday → window = all of Monday
 *         (defined for completeness; the `1-5` cron field means the cron never
 *         actually fires on a weekend).
 *
 * The 06:00 + 12:00 ticks both target the SAME next business day; the midday
 * safety tick re-runs over that same day to pick up next-day meetings booked or
 * rescheduled between the morning and midday passes (the input-hash skip makes
 * the unchanged ones free).
 *
 * Weekends are excluded as MEETING DAYS only implicitly: the cron's `1-5`
 * day-of-week field means no tick originates on Sat/Sun, and the next-business-day
 * computation never targets a Saturday or Sunday.
 *
 * NO HOLIDAY CALENDAR in v1 — a public holiday is treated as an ordinary
 * business day (documented limitation; agendas for a holiday simply won't have
 * a meeting to attach to). Adding a holiday calendar is a future extension.
 *
 * DST-correct: the tz→UTC conversion of the window-end midnight uses the
 * standard two-pass Intl.DateTimeFormat offset technique, so the 00:00 ET
 * boundary lands correctly across the spring-forward / fall-back transitions.
 */

export interface BusinessDayWindow {
  /** Window start (inclusive) = 00:00 `tz` of the next business day, in UTC ms. */
  startMs: number;
  /** Window end (exclusive) = 00:00 `tz` of the day after the next business day, in UTC ms. */
  endMs: number;
  /** ISO8601 of `startMs` (for the Calendar timeMin query bound). */
  startIso: string;
  /** ISO8601 of `endMs` (for the Calendar timeMax query bound). */
  endIso: string;
  /** The next business day as a `YYYY-MM-DD` local date in `tz` (for logging). */
  nextBusinessDate: string;
  /** True when the next business day is reached across a weekend (Fri/Sat/Sun tick → Monday). */
  spansWeekend: boolean;
}

export interface LocalYmd {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
}

/**
 * Wall-clock Y/M/D of an instant in a given IANA timezone.
 *
 * Exported (R7) — the founder-cost-digest window math reuses the same
 * DST-correct primitives rather than cloning them.
 */
export function localYmd(instantMs: number, tz: string): LocalYmd {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(instantMs));
  const get = (type: string): number =>
    Number.parseInt(parts.find((p) => p.type === type)?.value ?? 'NaN', 10);
  return { year: get('year'), month: get('month'), day: get('day') };
}

/**
 * The tz offset (localWallClock − UTC, in ms) in effect at `instantMs` in `tz`.
 * Derived by formatting the instant into tz wall-clock parts and diffing against
 * the same parts interpreted as UTC.
 */
function tzOffsetMs(instantMs: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(instantMs));
  const get = (type: string): number =>
    Number.parseInt(parts.find((p) => p.type === type)?.value ?? 'NaN', 10);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second')
  );
  return asUtc - instantMs;
}

/**
 * The absolute UTC ms for a wall-clock local time (Y/M/D 00:00:00) in `tz`.
 * Two-pass technique: approximate the offset, then refine once to land DST
 * transitions correctly (midnight is never inside the ambiguous fall-back hour,
 * so a single refinement suffices). Exported (R7) — see localYmd.
 */
export function zonedMidnightUtcMs(ymd: LocalYmd, tz: string): number {
  const naiveUtc = Date.UTC(ymd.year, ymd.month - 1, ymd.day, 0, 0, 0);
  const off1 = tzOffsetMs(naiveUtc, tz);
  let utc = naiveUtc - off1;
  const off2 = tzOffsetMs(utc, tz);
  if (off2 !== off1) utc = naiveUtc - off2;
  return utc;
}

/** Day-of-week (0=Sun..6=Sat) for a local calendar date, independent of time/tz. */
function dowOf(ymd: LocalYmd): number {
  return new Date(Date.UTC(ymd.year, ymd.month - 1, ymd.day)).getUTCDay();
}

/**
 * Add `n` whole days to a local calendar date (calendar arithmetic,
 * DST-agnostic). Negative `n` subtracts. Exported (R7) — see localYmd.
 */
export function addLocalDays(ymd: LocalYmd, n: number): LocalYmd {
  const d = new Date(Date.UTC(ymd.year, ymd.month - 1, ymd.day));
  d.setUTCDate(d.getUTCDate() + n);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Compute the agenda-prep window for a tick at `now` (interpreted in `tz`).
 *
 * @param now Tick instant.
 * @param tz  IANA timezone (the only caller passes 'America/New_York').
 * @returns The `[startMs, endMs)` window plus labels — see {@link BusinessDayWindow}.
 */
export function nextBusinessDayWindow(now: Date, tz: string): BusinessDayWindow {
  const today = localYmd(now.getTime(), tz);
  const dow = dowOf(today);

  // Days from `today` to the next business day:
  //   Mon(1)–Thu(4) → +1 (next calendar day, a weekday)
  //   Fri(5)        → +3 (skip Sat+Sun → Monday)
  //   Sat(6)        → +2 (→ Monday)
  //   Sun(0)        → +1 (→ Monday)
  let daysToNextBusiness: number;
  if (dow >= 1 && dow <= 4) daysToNextBusiness = 1;
  else if (dow === 5) daysToNextBusiness = 3;
  else if (dow === 6) daysToNextBusiness = 2;
  else daysToNextBusiness = 1; // Sunday

  const nextBusiness = addLocalDays(today, daysToNextBusiness);
  // Start (inclusive) = 00:00 of the next business day — the window NEVER includes
  // the current day, so agendas are always prepared a full business-day ahead.
  const startMs = zonedMidnightUtcMs(nextBusiness, tz);
  // End (exclusive) = 00:00 of the day AFTER the next business day, so the window
  // is exactly that one business day.
  const endLocalDate = addLocalDays(nextBusiness, 1);
  const endMs = zonedMidnightUtcMs(endLocalDate, tz);

  return {
    startMs,
    endMs,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    nextBusinessDate: `${nextBusiness.year}-${pad2(nextBusiness.month)}-${pad2(nextBusiness.day)}`,
    // Fri/Sat/Sun ticks reach across the weekend to Monday.
    spansWeekend: dow === 5 || dow === 6 || dow === 0,
  };
}
