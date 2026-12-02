/**
 * apps/web/app/admin/queues/_components/dead-letter-list.tsx
 *
 * Table for the dead-letters tab of /admin/queues: per-row kind badge,
 * drilldown link to the job's target page, expandable lastError.
 */

import Link from 'next/link';

import { Card, CardHeader, CardTitle, CardDescription, CardContent, Text } from '@client/ui';

import type {
  CascadeKindOrUnknown,
  OrchestratorDlqFilters,
  OrchestratorDlqRow,
} from '@/lib/admin/load-orchestrator-dlq';
import { deadLettersHref } from '../_lib/dead-letters-query';
import { formatDateTime } from '@/lib/format/date';

interface DeadLetterListProps {
  rows: OrchestratorDlqRow[];
  totalCount: number;
  filters: OrchestratorDlqFilters;
}

export function DeadLetterList({ rows, totalCount, filters }: DeadLetterListProps) {
  const startIdx = totalCount === 0 ? 0 : (filters.page - 1) * filters.pageSize + 1;
  const endIdx = Math.min(filters.page * filters.pageSize, totalCount);
  const totalPages = totalCount === 0 ? 1 : Math.ceil(totalCount / filters.pageSize);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Dead-letter rows</CardTitle>
        <CardDescription>
          {totalCount === 0
            ? 'No dead-letter rows in this period.'
            : `${startIdx}–${endIdx} of ${totalCount} (page ${filters.page} of ${totalPages})`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <Text className="text-sm text-muted-foreground">
            No dead-letter rows in this period match the current filters. (Workers retry failed jobs
            before dead-lettering — an empty list means every job finished within its retry budget.)
          </Text>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="text-left text-muted-foreground border-b border-border">
                  <th className="py-2 pr-3">Occurred at</th>
                  <th className="py-2 pr-3">Queue kind</th>
                  <th className="py-2 pr-3">Target</th>
                  <th className="py-2 pr-3">Idempotency key</th>
                  <th className="py-2 pr-3">Attempts</th>
                  <th className="py-2 pr-3">Last error</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <DlqRow key={r.audit.id} row={r} />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {totalPages > 1 && <PaginationControls filters={filters} totalPages={totalPages} />}
      </CardContent>
    </Card>
  );
}

function DlqRow({ row }: { row: OrchestratorDlqRow }) {
  const { audit, payload, cascadeKind, drilldownUrl } = row;
  return (
    <tr className="bg-red-50 border-b border-border last:border-b-0 align-top">
      <td className="py-2 pr-3 font-mono text-muted-foreground whitespace-nowrap">
        {formatDateTime(audit.createdAt)}
      </td>
      <td className="py-2 pr-3">
        <span
          className={`inline-block px-2 py-0.5 rounded font-mono text-[10px] ${cascadeKindBadgeClass(cascadeKind)}`}
        >
          {cascadeKind}
        </span>
      </td>
      <td className="py-2 pr-3 font-mono">
        {drilldownUrl ? (
          <Link href={drilldownUrl} className="underline hover:no-underline">
            {audit.targetType ?? '—'}#{audit.targetId ?? '—'}
          </Link>
        ) : (
          <span className="text-muted-foreground">
            {audit.targetType ?? '—'}#{audit.targetId ?? '—'}
          </span>
        )}
      </td>
      <td className="py-2 pr-3 font-mono break-all text-[10px]">{payload.idempotencyKey ?? '—'}</td>
      <td className="py-2 pr-3 font-mono">{payload.attemptsMade ?? '—'}</td>
      <td className="py-2 pr-3">
        {payload.lastError ? (
          <details>
            <summary className="cursor-pointer text-red-700 font-mono text-[10px]">
              {truncate(payload.lastError, 80)}
            </summary>
            <pre className="mt-2 p-2 bg-muted rounded text-[10px] whitespace-pre-wrap break-all">
              {payload.lastError}
            </pre>
          </details>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </td>
    </tr>
  );
}

function PaginationControls({
  filters,
  totalPages,
}: {
  filters: OrchestratorDlqFilters;
  totalPages: number;
}) {
  const prevHref = deadLettersHref(filters, { page: String(Math.max(1, filters.page - 1)) });
  const nextHref = deadLettersHref(filters, {
    page: String(Math.min(totalPages, filters.page + 1)),
  });
  return (
    <div className="flex items-center justify-between mt-3 text-sm">
      {filters.page > 1 ? (
        <Link href={prevHref} className="px-3 py-1.5 rounded border hover:bg-muted">
          ← Previous
        </Link>
      ) : (
        <span className="px-3 py-1.5 rounded border text-muted-foreground opacity-50">
          ← Previous
        </span>
      )}
      <span className="text-muted-foreground">
        Page {filters.page} of {totalPages}
      </span>
      {filters.page < totalPages ? (
        <Link href={nextHref} className="px-3 py-1.5 rounded border hover:bg-muted">
          Next →
        </Link>
      ) : (
        <span className="px-3 py-1.5 rounded border text-muted-foreground opacity-50">Next →</span>
      )}
    </div>
  );
}

function cascadeKindBadgeClass(kind: CascadeKindOrUnknown): string {
  switch (kind) {
    case 'gdpr_erasure':
      return 'bg-rose-100 text-rose-800';
    case 'cleanup_tokens':
      return 'bg-slate-100 text-slate-800';
    case 'unknown':
    default:
      return 'bg-muted text-foreground';
  }
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}
