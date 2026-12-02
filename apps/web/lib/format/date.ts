/**
 * apps/web/lib/format/date.ts
 *
 * How the portal prints dates. Everything is UTC — the portal's audience
 * spans timezones and the audit trail must read the same for everyone — and
 * a missing or invalid date prints as an em dash. Pure, so server and
 * client components share it.
 *
 *   formatDate(d)             2026-10-29
 *   formatDateTimeMinutes(d)  2026-10-29 14:05 UTC
 *   formatDateTime(d)         2026-10-29 14:05:09 UTC
 *   toYmd(d)                  2026-10-29   (for <input type="date"> / URLs; no dash fallback)
 */

export const MISSING_DATE = '—';

type DateInput = Date | string | null | undefined;

function asValidDate(d: DateInput): Date | null {
  if (d === null || d === undefined || d === '') return null;
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatDate(d: DateInput): string {
  const date = asValidDate(d);
  return date ? date.toISOString().slice(0, 10) : MISSING_DATE;
}

export function formatDateTimeMinutes(d: DateInput): string {
  const date = asValidDate(d);
  return date ? `${date.toISOString().replace('T', ' ').slice(0, 16)} UTC` : MISSING_DATE;
}

export function formatDateTime(d: DateInput): string {
  const date = asValidDate(d);
  return date ? `${date.toISOString().replace('T', ' ').slice(0, 19)} UTC` : MISSING_DATE;
}

export function toYmd(d: Date): string {
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}
