/**
 * apps/web/lib/admin/_lib/search-param-helpers.ts
 *
 * Shared search-param parsing helpers consumed by every admin observability
 * surface's parseSearchParams function. Extracted at S82 when each surface
 * grew a sibling route handler that needed identical parsing — duplicating
 * these tiny helpers 5 ways invites divergence.
 *
 * Pure functions; no side effects. Safe in both Server Component and Route
 * Handler contexts.
 */

export function pickString(v: string | string[] | undefined): string | undefined {
  if (Array.isArray(v)) return v[0];
  return v;
}

export function parseDateInput(
  s: string | undefined,
  opts: { endOfDay?: boolean } = {}
): Date | undefined {
  if (!s) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return undefined;
  const [, y, mo, d] = m;
  const date = opts.endOfDay
    ? new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), 23, 59, 59, 999))
    : new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), 0, 0, 0, 0));
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export { toYmd } from '@/lib/format/date';
