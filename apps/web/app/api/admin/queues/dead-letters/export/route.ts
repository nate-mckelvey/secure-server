/**
 * apps/web/app/api/admin/queues/dead-letters/export/route.ts
 *
 * CSV/JSON egress for the dead-letters tab of /admin/queues. The export
 * resource stays 'orchestrator-dlq' so the admin.orchestrator_dlq.export
 * audit trail is continuous.
 */

import { requireDataStreamAccess } from '@/lib/auth-helpers';
import { loadOrchestratorDlq, type OrchestratorDlqRow } from '@/lib/admin/load-orchestrator-dlq';
import { parseSearchParams } from '@/app/admin/queues/_lib/parse-search-params';
import { createAdminExportRoute, exportPlan } from '@/lib/admin/_lib/admin-export-route';
import type { ExportColumn } from '@/lib/admin/_lib/serve-export';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const csvColumns: ExportColumn<OrchestratorDlqRow>[] = [
  { header: 'Audit ID', path: (r) => r.audit.id },
  { header: 'Cascade Kind', path: (r) => r.cascadeKind },
  { header: 'Action Type', path: (r) => r.audit.actionType },
  { header: 'Target Type', path: (r) => r.audit.targetType },
  { header: 'Target ID', path: (r) => r.audit.targetId },
  { header: 'Drilldown URL', path: (r) => r.drilldownUrl },
  { header: 'Idempotency Key', path: (r) => r.payload.idempotencyKey ?? null },
  { header: 'Attempts Made', path: (r) => r.payload.attemptsMade ?? null },
  { header: 'Last Error', path: (r) => r.payload.lastError ?? null },
  { header: 'Job ID', path: (r) => r.payload.jobId ?? null },
  { header: 'Actor User ID', path: (r) => r.audit.actorUserId },
  { header: 'Created At', path: (r) => r.audit.createdAt },
];

export const GET = createAdminExportRoute({
  authorize: () => requireDataStreamAccess('/admin/queues?tab=dead-letters'),
  resource: 'orchestrator-dlq',
  suggestedNarrowing:
    'Try a narrower period preset (trailing_30d → current_month) or filter by queue kind (cascadeKind).',
  plan: async ({ params }) => {
    const filters = parseSearchParams(params);
    const result = await loadOrchestratorDlq({ ...filters, includeAllRows: true, skipKpis: true });
    return exportPlan({
      columns: csvColumns,
      rows: result.rows,
      totalCount: result.totalCount,
      period: filters.period.preset,
      filters: {
        period: filters.period.preset,
        periodStart: filters.period.periodStart.toISOString(),
        periodEnd: filters.period.periodEnd.toISOString(),
        cascadeKind: filters.cascadeKind,
        idempotencyKeySearch: filters.idempotencyKeySearch,
      },
    });
  },
});
