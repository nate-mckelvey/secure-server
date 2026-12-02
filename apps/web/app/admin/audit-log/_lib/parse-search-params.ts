/**
 * apps/web/app/admin/audit-log/_lib/parse-search-params.ts
 *
 * S144 Path BU — Single URL-parsing source of truth for /admin/audit-log
 * (the page + any future /api/admin/audit-log/export route handler). Mirrors
 * the S82 canonical pattern at /admin/queues/_lib.
 */

import { pickString, parseDateInput } from '@/lib/admin/_lib/search-param-helpers';
import {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  AUDIT_LOG_PAGE_SIZE_DEFAULT,
  AUDIT_LOG_PAGE_SIZE_MAX,
  REDACTED_FILTER_VALUES,
  type AdminPeriodPreset,
  type AuditLogOverviewFilters,
  type RedactedFilter,
} from '@/lib/admin/load-audit-log-overview';

export function parseSearchParams(
  sp: Record<string, string | string[] | undefined>
): AuditLogOverviewFilters {
  const presetRaw = pickString(sp.period);
  const preset: AdminPeriodPreset = ADMIN_PERIOD_PRESETS.includes(presetRaw as AdminPeriodPreset)
    ? (presetRaw as AdminPeriodPreset)
    : 'trailing_30d';

  const customFrom = parseDateInput(pickString(sp.from));
  const customTo = parseDateInput(pickString(sp.to), { endOfDay: true });
  const period = resolveAdminPeriod(preset, customFrom, customTo);

  const actionTypePrefixRaw = pickString(sp.actionTypePrefix);
  const actionTypePrefix =
    actionTypePrefixRaw && actionTypePrefixRaw.trim() !== ''
      ? actionTypePrefixRaw.trim()
      : undefined;

  const actorUserIdRaw = pickString(sp.actorUserId);
  const actorUserId =
    actorUserIdRaw && /^\d+$/.test(actorUserIdRaw) ? Number(actorUserIdRaw) : undefined;

  const targetTypeRaw = pickString(sp.targetType);
  const targetType =
    targetTypeRaw && targetTypeRaw.trim() !== '' ? targetTypeRaw.trim() : undefined;

  const redactedFilterRaw = pickString(sp.redactedFilter);
  const redactedFilter: RedactedFilter = REDACTED_FILTER_VALUES.includes(
    redactedFilterRaw as RedactedFilter
  )
    ? (redactedFilterRaw as RedactedFilter)
    : 'all';

  const pageRaw = pickString(sp.page);
  const pageSizeRaw = pickString(sp.pageSize);

  return {
    period,
    actionTypePrefix,
    actorUserId,
    targetType,
    redactedFilter,
    page: pageRaw && /^\d+$/.test(pageRaw) ? Math.max(1, Number(pageRaw)) : 1,
    pageSize:
      pageSizeRaw && /^\d+$/.test(pageSizeRaw)
        ? Math.min(AUDIT_LOG_PAGE_SIZE_MAX, Math.max(1, Number(pageSizeRaw)))
        : AUDIT_LOG_PAGE_SIZE_DEFAULT,
  };
}
