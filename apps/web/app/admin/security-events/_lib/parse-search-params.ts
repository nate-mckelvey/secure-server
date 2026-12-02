/**
 * apps/web/app/admin/security-events/_lib/parse-search-params.ts
 *
 * URL ⇄ filters for /admin/security-events. `securityEventsQuery` is the
 * inverse of `parseSearchParams` (pagination links + sign-in callback).
 */

import { pickString, parseDateInput, toYmd } from '@/lib/admin/_lib/search-param-helpers';
import {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  SEVERITY_FILTER_VALUES,
  type AdminPeriodPreset,
  type SecurityEventsFilters,
  type SeverityFilter,
} from '@/lib/admin/load-security-events';

const EVENT_TYPE_PREFIX_MAX = 100;

export function parseSearchParams(
  sp: Record<string, string | string[] | undefined>
): SecurityEventsFilters {
  const presetRaw = pickString(sp.period);
  const preset: AdminPeriodPreset = ADMIN_PERIOD_PRESETS.includes(presetRaw as AdminPeriodPreset)
    ? (presetRaw as AdminPeriodPreset)
    : 'trailing_30d';
  const period = resolveAdminPeriod(
    preset,
    parseDateInput(pickString(sp.from)),
    parseDateInput(pickString(sp.to), { endOfDay: true })
  );

  const severityRaw = pickString(sp.severity);
  const severity: SeverityFilter = SEVERITY_FILTER_VALUES.includes(severityRaw as SeverityFilter)
    ? (severityRaw as SeverityFilter)
    : 'all';

  const prefixRaw = pickString(sp.eventType)?.trim().slice(0, EVENT_TYPE_PREFIX_MAX);
  const pageRaw = pickString(sp.page);

  return {
    period,
    severity,
    eventTypePrefix: prefixRaw ? prefixRaw : undefined,
    page: pageRaw && /^\d+$/.test(pageRaw) ? Math.max(1, Number(pageRaw)) : 1,
  };
}

export function securityEventsQuery(
  filters: SecurityEventsFilters,
  overrides: Record<string, string> = {}
): string {
  const merged: Record<string, string | undefined> = {
    period: filters.period.preset !== 'trailing_30d' ? filters.period.preset : undefined,
    from: filters.period.preset === 'custom' ? toYmd(filters.period.periodStart) : undefined,
    to: filters.period.preset === 'custom' ? toYmd(filters.period.periodEnd) : undefined,
    severity: filters.severity !== 'all' ? filters.severity : undefined,
    eventType: filters.eventTypePrefix,
    page: filters.page > 1 ? String(filters.page) : undefined,
    ...overrides,
  };
  return Object.entries(merged)
    .filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

export function securityEventsHref(
  filters: SecurityEventsFilters,
  overrides: Record<string, string> = {}
): string {
  const query = securityEventsQuery(filters, overrides);
  return query ? `/admin/security-events?${query}` : '/admin/security-events';
}
