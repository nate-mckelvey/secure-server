/**
 * apps/web/app/admin/queues/_components/live-queues.tsx
 *
 * The live tab of /admin/queues: a current-moment BullMQ snapshot of every
 * queue in ORCHESTRATOR_QUEUE_NAMES (packages/shared/src/queue.ts) plus the
 * latest failed jobs. Auto-refreshes every 30s via <meta refresh>, no
 * client JS.
 *
 * Mutations, all through ConfirmQueueActionModal:
 *   - per failed job: Retry (single job; bounded blast)
 *   - per queue: Pause | Resume (reversible pair) + Clear failed jobs
 *     (high blast; type-to-confirm; the dead-letter audit rows survive)
 *
 * Resilience comes from the loader: per-queue 2s timeout, per-queue
 * unreachable fallback, per-request fresh IORedis connection.
 */

import Link from 'next/link';

import { Card, CardHeader, CardTitle, CardDescription, CardContent, Stack, Text } from '@client/ui';

import {
  loadBullmqQueueState,
  isBullmqQueueRow,
  type BullmqLatestFailedJob,
  type BullmqQueueResult,
  type BullmqQueueRow,
} from '@/lib/admin/load-bullmq-queue-state';
import { ConfirmQueueActionModal } from './confirm-queue-action-modal';

export async function LiveQueues() {
  const state = await loadBullmqQueueState();

  return (
    <>
      <meta httpEquiv="refresh" content="30" />
      <Text className="text-xs text-muted-foreground font-mono mb-4">
        Last read at {state.lastReadAt.toISOString()} · auto-refreshes every 30s
      </Text>

      {state.connectionError !== null ? (
        <ConnectionErrorBanner message={state.connectionError} />
      ) : (
        <Stack className="gap-6">
          <KpiSection queues={state.queues} />
          <QueueStateTable queues={state.queues} />
          <LatestFailedJobsSection queues={state.queues} />
        </Stack>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Connection-error banner
// ---------------------------------------------------------------------------

function ConnectionErrorBanner({ message }: { message: string }) {
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="text-xs uppercase tracking-wide text-amber-700">Redis unavailable</div>
        <div className="mt-2 text-sm">
          The BullMQ admin API could not be reached. The page falls back to a clean error rather
          than crashing — investigate Redis health, then refresh.
        </div>
        <div className="mt-2 text-xs text-muted-foreground font-mono">{message}</div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// KPI section — aggregate counts across all queues
// ---------------------------------------------------------------------------

function KpiSection({ queues }: { queues: BullmqQueueResult[] }) {
  const healthy = queues.filter(isBullmqQueueRow);
  const unreachable = queues.length - healthy.length;
  const totals = healthy.reduce(
    (acc, q) => ({
      waiting: acc.waiting + q.counts.waiting,
      active: acc.active + q.counts.active,
      failed: acc.failed + q.counts.failed,
      delayed: acc.delayed + q.counts.delayed,
      paused: acc.paused + q.counts.paused,
    }),
    { waiting: 0, active: 0, failed: 0, delayed: 0, paused: 0 }
  );

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-4">
      <KpiCard label="Queues" value={String(queues.length)} sublabel="worker queues" />
      <KpiCard
        label="Reachable"
        value={String(healthy.length)}
        sublabel={unreachable > 0 ? `${unreachable} unreachable` : 'all reachable'}
        accent={unreachable > 0 ? 'negative' : 'positive'}
      />
      <KpiCard label="Waiting" value={String(totals.waiting)} sublabel="jobs enqueued + idle" />
      <KpiCard label="Active" value={String(totals.active)} sublabel="being processed now" />
      <KpiCard
        label="Failed"
        value={String(totals.failed)}
        sublabel="awaiting DLQ / cleanup"
        accent={totals.failed > 0 ? 'negative' : 'positive'}
      />
      <KpiCard
        label="Delayed + paused"
        value={String(totals.delayed + totals.paused)}
        sublabel="scheduled or paused"
      />
    </div>
  );
}

function KpiCard({
  label,
  value,
  sublabel,
  accent = 'neutral',
}: {
  label: string;
  value: string;
  sublabel: string;
  accent?: 'neutral' | 'positive' | 'negative';
}) {
  const colorClass =
    accent === 'positive' ? 'text-green-700' : accent === 'negative' ? 'text-red-700' : '';
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="text-xs text-muted-foreground uppercase tracking-wide">{label}</div>
        <div className={`mt-1 text-2xl font-semibold ${colorClass}`}>{value}</div>
        <div className="text-xs text-muted-foreground mt-1">{sublabel}</div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Per-queue state table
// ---------------------------------------------------------------------------

function QueueStateTable({ queues }: { queues: BullmqQueueResult[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Per-queue state</CardTitle>
        <CardDescription>
          Live counts from BullMQ&apos;s admin API. A job that runs out of retries is also recorded
          on the Dead letters tab, which survives Clear failed jobs. Per-queue actions: Pause↔Resume
          (reversible) + Clear failed jobs (high blast; type-to-confirm). Click a queue name for its
          dead letters.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b">
              <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground">
                <th className="py-2 pr-4">Queue</th>
                <th className="py-2 pr-4 text-right">Waiting</th>
                <th className="py-2 pr-4 text-right">Active</th>
                <th className="py-2 pr-4 text-right">Completed</th>
                <th className="py-2 pr-4 text-right">Failed</th>
                <th className="py-2 pr-4 text-right">Delayed</th>
                <th className="py-2 pr-4 text-right">Paused</th>
                <th className="py-2 pr-4 text-right">Prioritized</th>
                <th className="py-2 pr-4">Actions</th>
              </tr>
            </thead>
            <tbody>
              {queues.map((q) =>
                isBullmqQueueRow(q) ? (
                  <QueueRowCells key={q.name} row={q} />
                ) : (
                  <tr key={q.name} className="border-b bg-amber-50/40">
                    <td className="py-2 pr-4 font-mono text-xs">{q.name}</td>
                    <td className="py-2 pr-4 text-xs text-amber-700" colSpan={8}>
                      unreachable — {q.error}
                    </td>
                  </tr>
                )
              )}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}

function QueueRowCells({ row }: { row: BullmqQueueRow }) {
  const failedClass = row.counts.failed > 0 ? 'text-red-700 font-medium' : '';
  const pausedBadge = row.queuePaused ? (
    <span className="ml-2 inline-block px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-medium uppercase tracking-wide">
      paused
    </span>
  ) : null;
  return (
    <tr className="border-b">
      <td className="py-2 pr-4 font-mono text-xs">
        <Link
          href={`/admin/queues?tab=dead-letters&cascadeKind=${row.name.replace(/-/g, '_')}`}
          className="hover:underline"
        >
          {row.name}
        </Link>
        {pausedBadge}
      </td>
      <td className="py-2 pr-4 text-right font-mono">{row.counts.waiting}</td>
      <td className="py-2 pr-4 text-right font-mono">{row.counts.active}</td>
      <td className="py-2 pr-4 text-right font-mono">{row.counts.completed}</td>
      <td className={`py-2 pr-4 text-right font-mono ${failedClass}`}>{row.counts.failed}</td>
      <td className="py-2 pr-4 text-right font-mono">{row.counts.delayed}</td>
      <td className="py-2 pr-4 text-right font-mono">{row.counts.paused}</td>
      <td className="py-2 pr-4 text-right font-mono">{row.counts.prioritized}</td>
      <td className="py-2 pr-4">
        <div className="flex gap-1 flex-wrap">
          {row.queuePaused ? (
            <ConfirmQueueActionModal kind="resume_queue" queueName={row.name} />
          ) : (
            <ConfirmQueueActionModal kind="pause_queue" queueName={row.name} />
          )}
          {row.counts.failed > 0 && (
            <ConfirmQueueActionModal
              kind="clear_failed_jobs"
              queueName={row.name}
              failedCount={row.counts.failed}
            />
          )}
        </div>
      </td>
    </tr>
  );
}

// ---------------------------------------------------------------------------
// Latest failed jobs section
// ---------------------------------------------------------------------------

function LatestFailedJobsSection({ queues }: { queues: BullmqQueueResult[] }) {
  const queuesWithFailures = queues
    .filter(isBullmqQueueRow)
    .filter((q) => q.latestFailed.length > 0);

  if (queuesWithFailures.length === 0) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Latest failed jobs</CardTitle>
          <CardDescription>
            None across any queue. <code className="font-mono">removeOnFail</code> sweep may have
            cleared older failures.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Latest failed jobs</CardTitle>
        <CardDescription>
          Up to 10 most recent failures per queue. Error messages truncated to 200 chars (defense
          against accidental secret echo in stack traces).
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Stack className="gap-6">
          {queuesWithFailures.map((q) => (
            <div key={q.name}>
              <div className="text-sm font-medium mb-2 font-mono">{q.name}</div>
              <FailedJobsTable jobs={q.latestFailed} queueName={q.name} />
            </div>
          ))}
        </Stack>
      </CardContent>
    </Card>
  );
}

function FailedJobsTable({
  jobs,
  queueName,
}: {
  jobs: BullmqLatestFailedJob[];
  queueName: string;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead className="border-b">
          <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground">
            <th className="py-2 pr-4">Job ID</th>
            <th className="py-2 pr-4 text-right">Attempts</th>
            <th className="py-2 pr-4">Failed at (UTC)</th>
            <th className="py-2 pr-4">Error (truncated)</th>
            <th className="py-2 pr-4">Action</th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((j, idx) => (
            <tr key={j.jobId ?? `idx-${idx}`} className="border-b align-top">
              <td className="py-2 pr-4 font-mono break-all">{j.jobId ?? '—'}</td>
              <td className="py-2 pr-4 text-right font-mono">{j.attemptsMade}</td>
              <td className="py-2 pr-4 font-mono whitespace-nowrap">
                {j.failedAt ? j.failedAt.toISOString() : '—'}
              </td>
              <td className="py-2 pr-4 font-mono break-words">{j.truncatedError || '—'}</td>
              <td className="py-2 pr-4">
                {j.jobId !== null ? (
                  <ConfirmQueueActionModal
                    kind="retry_failed_job"
                    queueName={queueName}
                    jobId={j.jobId}
                  />
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
