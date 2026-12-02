/**
 * apps/web/app/admin/agent-invocations/_lib/parse-search-params.ts
 *
 * Extracted at S82 from the page component so the sibling /api route handler
 * (export endpoint) can reuse identical URL-search-param parsing. The page
 * imports `parseSearchParams` from here instead of defining it inline.
 */

import { pickString, parseDateInput } from '@/lib/admin/_lib/search-param-helpers';
import {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  INVOCATIONS_PAGE_SIZE_DEFAULT,
  INVOCATIONS_PAGE_SIZE_MAX,
  INVOCATION_PARENT_TYPES,
  type AdminPeriodPreset,
  type AgentInvocationsOverviewFilters,
  type InvocationParentType,
} from '@/lib/admin/load-agent-invocations-overview';

export function parseSearchParams(
  sp: Record<string, string | string[] | undefined>
): AgentInvocationsOverviewFilters {
  const presetRaw = pickString(sp.period);
  const preset: AdminPeriodPreset = ADMIN_PERIOD_PRESETS.includes(presetRaw as AdminPeriodPreset)
    ? (presetRaw as AdminPeriodPreset)
    : 'trailing_30d';

  const customFrom = parseDateInput(pickString(sp.from));
  const customTo = parseDateInput(pickString(sp.to), { endOfDay: true });
  const period = resolveAdminPeriod(preset, customFrom, customTo);

  const agentId = pickString(sp.agentId)?.trim() || undefined;
  const model = pickString(sp.model)?.trim() || undefined;
  const parentTypeRaw = pickString(sp.parentType);
  const parentType = INVOCATION_PARENT_TYPES.includes(parentTypeRaw as InvocationParentType)
    ? (parentTypeRaw as InvocationParentType)
    : undefined;
  const parentIdRaw = pickString(sp.parentId);
  const parentId =
    parentType && parentIdRaw && /^\d+$/.test(parentIdRaw) ? Number(parentIdRaw) : undefined;
  const errorOnlyRaw = pickString(sp.errorOnly);
  const errorOnly = errorOnlyRaw === '1' || errorOnlyRaw === 'true' ? true : undefined;
  const pageRaw = pickString(sp.page);
  const pageSizeRaw = pickString(sp.pageSize);

  return {
    period,
    agentId,
    model,
    parentType,
    parentId,
    errorOnly,
    page: pageRaw && /^\d+$/.test(pageRaw) ? Math.max(1, Number(pageRaw)) : 1,
    pageSize:
      pageSizeRaw && /^\d+$/.test(pageSizeRaw)
        ? Math.min(INVOCATIONS_PAGE_SIZE_MAX, Math.max(1, Number(pageSizeRaw)))
        : INVOCATIONS_PAGE_SIZE_DEFAULT,
  };
}
