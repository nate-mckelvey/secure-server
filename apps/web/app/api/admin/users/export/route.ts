/**
 * apps/web/app/api/admin/users/export/route.ts
 *
 * S84 egress endpoint for /admin/users. Clones S82 agent-invocations export
 * route verbatim with surgical edits. Per Q5 pre-commit: CSV includes all
 * admin-visible columns (email + name + tenant linkage stays under the
 * canonical "CSV = same data as UI table" S82 contract; defense-in-depth
 * audit row captures the export with filters + row count, never row contents).
 */

import { requireFounder } from '@/lib/auth-helpers';
import { loadUsersOverview, type UsersOverviewRow } from '@/lib/admin/load-users-overview';
import { parseSearchParams } from '@/app/admin/users/_lib/parse-search-params';
import { createAdminExportRoute, exportPlan } from '@/lib/admin/_lib/admin-export-route';
import type { ExportColumn } from '@/lib/admin/_lib/serve-export';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const csvColumns: ExportColumn<UsersOverviewRow>[] = [
  { header: 'ID', path: (r) => r.user.id },
  { header: 'Email', path: (r) => r.user.email },
  { header: 'Name', path: (r) => r.user.name },
  { header: 'Role', path: (r) => r.user.role },
  { header: 'Google SSO ID', path: (r) => r.user.googleSsoId },
  { header: 'Image URL', path: (r) => r.user.image },
  { header: 'Email Verified At', path: (r) => r.user.emailVerified },
  { header: 'Deleted At', path: (r) => r.user.deletedAt },
  { header: 'Created At', path: (r) => r.user.createdAt },
  { header: 'Updated At', path: (r) => r.user.updatedAt },
  { header: 'Chat Sessions Count', path: (r) => r.chatSessionsCount },
  { header: 'Agent Invocations Count', path: (r) => r.agentInvocationsCount },
];

export const GET = createAdminExportRoute({
  authorize: () => requireFounder('/admin/users'),
  resource: 'users',
  suggestedNarrowing:
    'Try a narrower period preset (trailing_year → trailing_90d) or filter by role / emailLike.',
  plan: async ({ params }) => {
    const filters = parseSearchParams(params);
    const result = await loadUsersOverview({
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
    role: filters.role,
    emailLike: filters.emailLike,
    showDeleted: filters.showDeleted,
  };
}
