/**
 * apps/web/app/api/admin/agent-invocations/export/route.ts
 *
 * S82 egress endpoint for /admin/agent-invocations. Pure observability
 * surface — CSV/JSON download of the same filterable row set the list page
 * renders. Reuses the page's parseSearchParams (single source of URL-
 * parsing truth) + the list loader extended with `includeAllRows` +
 * `skipKpis` options.
 *
 * Auth gate: requireDataStreamAccess('/admin/agent-invocations') redirects unauth
 * callers to the list page (NOT the export URL) so post-signin they can
 * re-trigger the download from the Export button.
 *
 * Response shapes:
 *   - 200 text/csv (or application/json) with Content-Disposition attachment
 *   - 413 application/json when totalCount > EXPORT_MAX_ROWS
 *   - 302 to /auth/signin for unauthenticated callers (via requireDataStreamAccess)
 *   - 404 for non-founders (via requireDataStreamAccess)
 */

import { notFoundWhileAiOff } from '@/lib/ai-surfaces';
import { requireDataStreamAccess } from '@/lib/auth-helpers';
import {
  loadAgentInvocationsOverview,
  abbreviateModelId,
  type AgentInvocationsOverviewRow,
} from '@/lib/admin/load-agent-invocations-overview';
import { parseSearchParams } from '@/app/admin/agent-invocations/_lib/parse-search-params';
import { createAdminExportRoute, exportPlan } from '@/lib/admin/_lib/admin-export-route';
import type { ExportColumn } from '@/lib/admin/_lib/serve-export';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const csvColumns: ExportColumn<AgentInvocationsOverviewRow>[] = [
  { header: 'ID', path: (r) => r.invocation.id },
  { header: 'Agent ID', path: (r) => r.invocation.agentId },
  { header: 'Model (abbreviated)', path: (r) => abbreviateModelId(r.invocation.model) },
  { header: 'Started At', path: (r) => r.invocation.startedAt },
  { header: 'Completed At', path: (r) => r.invocation.completedAt },
  { header: 'Duration (ms)', path: (r) => r.durationMs },
  { header: 'Cost USD', path: (r) => r.invocation.costUsd },
  { header: 'Input Tokens', path: (r) => r.invocation.inputTokens },
  { header: 'Output Tokens', path: (r) => r.invocation.outputTokens },
  { header: 'Outcome', path: (r) => r.outcome },
  { header: 'Error Message', path: (r) => r.invocation.errorMessage },
  { header: 'Parent Type', path: (r) => r.parent.parentType },
  { header: 'Parent ID', path: (r) => r.parent.parentId },
  { header: 'Chat Session ID', path: (r) => r.invocation.chatSessionId },
  { header: 'User ID', path: (r) => r.invocation.userId },
];

export const GET = createAdminExportRoute({
  authorize: async () => {
    const actor = await requireDataStreamAccess('/admin/agent-invocations');
    notFoundWhileAiOff();
    return actor;
  },
  resource: 'agent-invocations',
  suggestedNarrowing:
    'Try a narrower period preset (trailing_30d → current_month) or filter by agentId / parentType.',
  plan: async ({ params }) => {
    const filters = parseSearchParams(params);
    const result = await loadAgentInvocationsOverview({
      ...filters,
      includeAllRows: true,
      skipKpis: true,
    });
    return exportPlan({
      columns: csvColumns,
      rows: result.rows,
      totalCount: result.totalCount,
      period: filters.period.preset,
      filters: serializableFilters(filters),
    });
  },
});

function serializableFilters(
  filters: ReturnType<typeof parseSearchParams>
): Record<string, unknown> {
  return {
    period: filters.period.preset,
    periodStart: filters.period.periodStart.toISOString(),
    periodEnd: filters.period.periodEnd.toISOString(),
    agentId: filters.agentId,
    model: filters.model,
    parentType: filters.parentType,
    parentId: filters.parentId,
    errorOnly: filters.errorOnly,
  };
}
