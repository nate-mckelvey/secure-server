/**
 * apps/web/app/admin/queues/_lib/parse-search-params.ts
 *
 * Dead-letters tab filters. The page and the sibling
 * /api/admin/queues/dead-letters/export/route.ts handler both import
 * `parseSearchParams` from here (single URL-parsing source of truth).
 */

import { pickString, parseDateInput } from '@/lib/admin/_lib/search-param-helpers';
import {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  DLQ_PAGE_SIZE_DEFAULT,
  DLQ_PAGE_SIZE_MAX,
  CASCADE_KIND_FILTER_VALUES,
  type AdminPeriodPreset,
  type CascadeKindFilter,
  type OrchestratorDlqFilters,
} from '@/lib/admin/load-orchestrator-dlq';

export function parseSearchParams(
  sp: Record<string, string | string[] | undefined>
): OrchestratorDlqFilters {
  const presetRaw = pickString(sp.period);
  const preset: AdminPeriodPreset = ADMIN_PERIOD_PRESETS.includes(presetRaw as AdminPeriodPreset)
    ? (presetRaw as AdminPeriodPreset)
    : 'trailing_30d';

  const customFrom = parseDateInput(pickString(sp.from));
  const customTo = parseDateInput(pickString(sp.to), { endOfDay: true });
  const period = resolveAdminPeriod(preset, customFrom, customTo);

  const cascadeKindRaw = pickString(sp.cascadeKind);
  const cascadeKind: CascadeKindFilter = CASCADE_KIND_FILTER_VALUES.includes(
    cascadeKindRaw as CascadeKindFilter
  )
    ? (cascadeKindRaw as CascadeKindFilter)
    : 'all';

  const idempotencyKeySearchRaw = pickString(sp.idempotencyKey);
  const idempotencyKeySearch =
    idempotencyKeySearchRaw && idempotencyKeySearchRaw.trim() !== ''
      ? idempotencyKeySearchRaw.trim()
      : undefined;

  const pageRaw = pickString(sp.page);
  const pageSizeRaw = pickString(sp.pageSize);

  return {
    period,
    cascadeKind,
    idempotencyKeySearch,
    page: pageRaw && /^\d+$/.test(pageRaw) ? Math.max(1, Number(pageRaw)) : 1,
    pageSize:
      pageSizeRaw && /^\d+$/.test(pageSizeRaw)
        ? Math.min(DLQ_PAGE_SIZE_MAX, Math.max(1, Number(pageSizeRaw)))
        : DLQ_PAGE_SIZE_DEFAULT,
  };
}
