/**
 * apps/web/lib/admin/_lib/resolve-admin-period.ts
 *
 * Canonical period-resolution helper for admin observability surfaces (S79
 * extraction; first consumer S78 /admin/margin-reports — preserved via
 * type-alias re-exports — second consumer S79 /admin/delivery-events-ledger).
 *
 * Pure function — no DB, no I/O. Maps a preset name (+ optional custom
 * from/to dates) into a half-open [periodStart, periodEnd) interval.
 *
 * Why this lives at `_lib/` (private to admin):
 *   - apps/web/lib/admin/ is the home for admin loaders. This file is
 *     consumed by N admin loaders + the page components that parse search
 *     params, so it's not page-local.
 *   - The `_lib/` underscore directory is the Next.js convention for
 *     "private to this parent folder" — guards against accidental import
 *     from outside apps/web/lib/admin/.
 *
 * Future callers: brand-os-reports, keyword-research-cache, any future
 * /admin/<resource>-reports surface that needs the same 5-preset period
 * semantics.
 */

export type AdminPeriodPreset =
  | 'current_month'
  | 'trailing_30d'
  | 'trailing_90d'
  | 'trailing_year'
  | 'custom';

export const ADMIN_PERIOD_PRESETS: readonly AdminPeriodPreset[] = [
  'current_month',
  'trailing_30d',
  'trailing_90d',
  'trailing_year',
  'custom',
] as const;

export interface ResolvedAdminPeriod {
  preset: AdminPeriodPreset;
  periodStart: Date;
  periodEnd: Date;
}

/**
 * Resolve a preset name (and optional explicit from/to dates for the custom
 * preset) into a half-open [periodStart, periodEnd) interval. `now` is
 * injectable for testability.
 *
 * Trailing windows count back from `now`:
 *   - trailing_30d: [now - 30 days, now)
 *   - trailing_90d: [now - 90 days, now)
 *   - trailing_year: [now - 365 days, now)
 *
 * current_month uses the calendar month containing `now` (UTC).
 *
 * Custom requires both from + to; if either is missing or `to <= from`,
 * falls back to trailing_30d (the canonical default).
 */
export function resolveAdminPeriod(
  preset: AdminPeriodPreset,
  customFrom: Date | undefined,
  customTo: Date | undefined,
  now: Date = new Date()
): ResolvedAdminPeriod {
  const day = 24 * 60 * 60 * 1000;

  switch (preset) {
    case 'current_month': {
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
      const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
      return { preset, periodStart: start, periodEnd: end };
    }
    case 'trailing_90d':
      return { preset, periodStart: new Date(now.getTime() - 90 * day), periodEnd: now };
    case 'trailing_year':
      return { preset, periodStart: new Date(now.getTime() - 365 * day), periodEnd: now };
    case 'custom':
      if (customFrom && customTo && customTo.getTime() > customFrom.getTime()) {
        return { preset: 'custom', periodStart: customFrom, periodEnd: customTo };
      }
      // Fall through to trailing_30d on invalid custom inputs.
      return {
        preset: 'trailing_30d',
        periodStart: new Date(now.getTime() - 30 * day),
        periodEnd: now,
      };
    case 'trailing_30d':
    default:
      return {
        preset: 'trailing_30d',
        periodStart: new Date(now.getTime() - 30 * day),
        periodEnd: now,
      };
  }
}
