/**
 * apps/web/app/api/admin/chat-sessions/export/route.ts
 *
 * S84 egress endpoint for /admin/chat-sessions. Pure observability surface —
 * CSV/JSON download of the same filterable row set the list page renders.
 * Clones the S82 agent-invocations export route verbatim with surgical edits.
 *
 * Inherits all of S82's egress contract for free.
 */

import { notFoundWhileAiOff } from '@/lib/ai-surfaces';
import { requireFounder } from '@/lib/auth-helpers';
import {
  loadChatSessionsOverview,
  type ChatSessionsOverviewRow,
} from '@/lib/admin/load-chat-sessions-overview';
import { parseSearchParams } from '@/app/admin/chat-sessions/_lib/parse-search-params';
import { createAdminExportRoute, exportPlan } from '@/lib/admin/_lib/admin-export-route';
import type { ExportColumn } from '@/lib/admin/_lib/serve-export';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const csvColumns: ExportColumn<ChatSessionsOverviewRow>[] = [
  { header: 'ID', path: (r) => r.session.id },
  { header: 'Name', path: (r) => r.session.name },
  { header: 'Status', path: (r) => r.session.status },
  { header: 'Owner User ID', path: (r) => r.session.ownerUserId },
  { header: 'Owner Email', path: (r) => r.owner?.email ?? null },
  { header: 'Owner Name', path: (r) => r.owner?.name ?? null },
  { header: 'Client ID', path: (r) => r.session.clientId },
  { header: 'Client Name', path: (r) => r.client?.name ?? null },
  { header: 'Last Message At', path: (r) => r.session.lastMessageAt },
  { header: 'Created At', path: (r) => r.session.createdAt },
  { header: 'Updated At', path: (r) => r.session.updatedAt },
  { header: 'Linked Invocations', path: (r) => r.linkedInvocationsCount },
];

export const GET = createAdminExportRoute({
  authorize: async () => {
    const founder = await requireFounder('/admin/chat-sessions');
    notFoundWhileAiOff();
    return founder;
  },
  resource: 'chat-sessions',
  suggestedNarrowing:
    'Try a narrower period preset (trailing_30d → current_month) or filter by status / clientId / nameLike.',
  plan: async ({ params }) => {
    const filters = parseSearchParams(params);
    const result = await loadChatSessionsOverview({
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
    status: filters.status,
    clientId: filters.clientId,
    nameLike: filters.nameLike,
  };
}
