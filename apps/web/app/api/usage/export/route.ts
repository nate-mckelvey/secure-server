/**
 * apps/web/app/api/usage/export/route.ts
 *
 * R1 — CSV/JSON export of the signed-in user's OWN usage receipts
 * (full history, capped at EXPORT_MAX_ROWS). Mirrors the /api/admin/*
 * export endpoints' shape (same render helpers, same 413-over-cap
 * contract) but is a user-facing surface: auth is requireSignedInUser
 * (any role), the row set is tenant-scoped to the caller via the
 * chat_sessions ownership join in the query helper, and the audit row
 * records a self-service export.
 *
 * Response shapes:
 *   - 200 text/csv (or application/json) with Content-Disposition attachment
 *   - 413 application/json when the user's total row count > EXPORT_MAX_ROWS
 *   - 302 to /auth/signin for unauthenticated callers
 */

import { requireSignedInUser } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import {
  EXPORT_MAX_ROWS,
  buildExportFilename,
  parseExportFormat,
  renderCsv,
  renderJson,
  type ExportColumn,
} from '@/lib/admin/_lib/serve-export';
import { loadAllUserUsageRows, usageSourceLabel, type UsageRow } from '@/lib/usage/load-user-usage';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const csvColumns: ExportColumn<UsageRow>[] = [
  { header: 'ID', path: (r) => r.id },
  { header: 'Started At', path: (r) => r.startedAt },
  { header: 'Completed At', path: (r) => r.completedAt },
  { header: 'Chat Session ID', path: (r) => r.chatSessionId },
  { header: 'Chat', path: (r) => r.chatSessionName },
  { header: 'Agent', path: (r) => r.agentName },
  { header: 'Model', path: (r) => r.model },
  { header: 'Input Tokens', path: (r) => r.inputTokens },
  { header: 'Output Tokens', path: (r) => r.outputTokens },
  { header: 'Cost USD', path: (r) => r.costUsd },
  { header: 'Source', path: (r) => usageSourceLabel(r.usageSource) },
  { header: 'Errored', path: (r) => r.errored },
];

export async function GET(request: Request) {
  const user = await requireSignedInUser('/usage');

  const url = new URL(request.url);
  const format = parseExportFormat(url.searchParams.get('format'));

  const rows = await loadAllUserUsageRows(user.id, EXPORT_MAX_ROWS + 1);
  const overCap = rows.length > EXPORT_MAX_ROWS;
  const served = overCap ? rows.slice(0, EXPORT_MAX_ROWS) : rows;

  const now = new Date();
  const filename = buildExportFilename('usage-receipts', 'all_time', format, now);

  // Audit BEFORE returning — even cancelled downloads leave a trail. Row
  // contents never enter the payload (S82 canon).
  await auditLog({
    actionType: 'usage.export',
    actorUserId: user.id,
    targetType: 'agent_invocations',
    payload: {
      format,
      filename,
      rowCount: served.length,
      overCap,
      requestUrl: request.url,
    },
    auditReason: `User (${user.email}) exported their own usage receipts as ${format} (${served.length} rows)`,
  });

  if (overCap) {
    return new Response(
      JSON.stringify(
        {
          error: 'export_row_cap_exceeded',
          cap: EXPORT_MAX_ROWS,
          suggestedNarrowing:
            'Your usage history exceeds the export cap. Contact support for a full archive.',
        },
        null,
        2
      ),
      { status: 413, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
    );
  }

  const body = format === 'csv' ? renderCsv(csvColumns, served) : renderJson(served);
  const contentType =
    format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8';

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}
