/**
 * apps/web/app/admin/queues/_lib/dead-letters-query.ts
 *
 * URL serialization for the dead-letters tab — the inverse of
 * parse-search-params.ts. Shared by the tab (filters form, pagination,
 * export links) and the page's sign-in callback path.
 */

import { toYmd } from '@/lib/admin/_lib/search-param-helpers';
import {
  DLQ_PAGE_SIZE_DEFAULT,
  type OrchestratorDlqFilters,
} from '@/lib/admin/load-orchestrator-dlq';

export function deadLettersQuery(
  filters: OrchestratorDlqFilters,
  overrides: Record<string, string> = {}
): string {
  const parts: string[] = [];
  const merged: Record<string, string | undefined> = {
    tab: 'dead-letters',
    period: filters.period.preset !== 'trailing_30d' ? filters.period.preset : undefined,
    from: filters.period.preset === 'custom' ? toYmd(filters.period.periodStart) : undefined,
    to: filters.period.preset === 'custom' ? toYmd(filters.period.periodEnd) : undefined,
    cascadeKind: filters.cascadeKind !== 'all' ? filters.cascadeKind : undefined,
    idempotencyKey: filters.idempotencyKeySearch,
    page: filters.page > 1 ? String(filters.page) : undefined,
    pageSize: filters.pageSize !== DLQ_PAGE_SIZE_DEFAULT ? String(filters.pageSize) : undefined,
    ...overrides,
  };
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  }
  return parts.join('&');
}

export function deadLettersHref(
  filters: OrchestratorDlqFilters,
  overrides: Record<string, string> = {}
): string {
  return `/admin/queues?${deadLettersQuery(filters, overrides)}`;
}
