/**
 * apps/web/lib/builder-mcp/cron-schedule.ts
 *
 * Validate a schedule a builder wants to apply over MCP before it is saved:
 *   - a 5-field cron expression (minute hour day-of-month month day-of-week)
 *     that parses;
 *   - a real IANA timezone;
 *   - never more often than MIN_CRON_INTERVAL_MS between consecutive ticks
 *     (checked across the next SAMPLE_TICKS ticks, so a burst like
 *     `* 9 * * *` is caught even though it is quiet the rest of the day).
 */

import { parseExpression } from 'cron-parser';

export const MIN_CRON_INTERVAL_MS = 5 * 60 * 1000;
const SAMPLE_TICKS = 50;

export type CronScheduleCheck = { ok: true } | { ok: false; reason: string };

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function checkCronSchedule(
  expression: string,
  timezone: string,
  now: Date
): CronScheduleCheck {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    return {
      ok: false,
      reason: 'Use a 5-field cron expression: minute hour day-of-month month day-of-week.',
    };
  }
  if (!isValidTimezone(timezone)) return { ok: false, reason: `Unknown timezone: ${timezone}` };

  let ticks: number[];
  try {
    const interval = parseExpression(expression.trim(), { tz: timezone, currentDate: now });
    ticks = Array.from({ length: SAMPLE_TICKS }, () => interval.next().toDate().getTime());
  } catch (err) {
    return {
      ok: false,
      reason: `Unparseable cron expression: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  for (let i = 1; i < ticks.length; i++) {
    if (ticks[i]! - ticks[i - 1]! < MIN_CRON_INTERVAL_MS) {
      return { ok: false, reason: 'Schedules may not run more often than every 5 minutes.' };
    }
  }
  return { ok: true };
}
