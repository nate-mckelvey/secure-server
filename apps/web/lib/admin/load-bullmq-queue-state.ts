/**
 * apps/web/lib/admin/load-bullmq-queue-state.ts
 *
 * S131 — Server-side loader for the /admin/queues admin
 * observability surface (13th admin observability surface; first NEW admin
 * observation page since S105). Reads real-time BullMQ state directly from
 * Redis via the BullMQ admin API (`getJobCounts` + `getJobs(['failed'], ...)`)
 * for the 8 orchestrator queues enumerated by `ORCHESTRATOR_QUEUE_NAMES` at
 * `packages/shared/src/queue.ts`.
 *
 * Complementary to /admin/queues (dead letters) (S92) — that surface browses
 * forever-historical dead-letter audit_log rows; THIS surface shows the
 * CURRENT moment's queue depth + the most recent failed jobs (NOT yet
 * cleared by BullMQ's `removeOnComplete` / `removeOnFail` policies).
 *
 * Each per-queue read is wrapped in a 2s timeout (BULLMQ-ADMIN-API-CONNECTION-
 * TIMEOUT defense). A timed-out OR thrown read returns a per-queue
 * `{ unreachable: true, error }` marker instead of crashing the page — the
 * other queues still render. This is load-bearing for the dashboard's
 * usefulness during a Redis hiccup (when ops most needs visibility).
 *
 * Failed-job preview defense (KEY-MATERIAL-LOGGING-STYLE):
 *
 *   `failedReason` strings from BullMQ may embed the input payload in the
 *   stack trace; that payload might contain secrets (auth tokens, API keys,
 *   email addresses). Defensive truncation to 200 chars + a "(truncated)"
 *   suffix marker is the minimum-viable hygiene. NO raw payloads are
 *   forwarded by this loader — only `jobId` + `attemptsMade` + `failedAt`
 *   + truncated error message.
 *
 * Connection strategy:
 *
 *   Each loader invocation opens a fresh `IORedis` connection scoped to the
 *   request, creates 8 `Queue<>` handles against it, reads in parallel, then
 *   closes the connection. The shared `getQueueConnection()` singleton in
 *   `packages/shared/src/queue.ts` is NOT reused here because: (a) admin
 *   reads should not contend with the production producer's connection
 *   pool; (b) per-request lifetime makes leaks immediately visible (any
 *   leak grows linearly with admin traffic, which is low — easy to spot).
 *
 *   BULLMQ-CONNECTION-LEAK FOOTGUN (codified S131): every Queue + connection
 *   instance MUST be `.close()` / `.quit()` in a finally block. The page
 *   load completes in ~1s steady-state so the connection lifecycle is
 *   bounded.
 *
 * Pure observability — ZERO Server Actions (S131 Q2 sign-off). Mutation
 * actions (pause / resume / retry / clear-DLQ) deferred to S132+ if needed
 * surfaces operational pain that the read-only view doesn't address.
 *
 * @see apps/web/app/admin/queues/_components/live-queues.tsx (consumer)
 * @see packages/shared/src/queue.ts ORCHESTRATOR_QUEUE_NAMES (canonical list)
 * @see apps/web/app/admin/queues/_components/dead-letters.tsx (sister surface)
 */

import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import type { Redis } from 'ioredis';

import { getBullPrefix, ORCHESTRATOR_QUEUE_NAMES } from '@client/shared';

/**
 * Max chars retained from BullMQ's `failedReason` string in the per-job
 * preview. KEY-MATERIAL-LOGGING-STYLE defense: failure messages may embed
 * payload fragments containing secrets. Codified S106 + S130; reinforced
 * S131 inside this admin surface.
 */
export const FAILED_REASON_TRUNCATE_CHARS = 200;

/**
 * Max number of latest-failed jobs returned per queue. Keeps the page light
 * for ops scan-detection; admins drilling deeper inspect `/admin/orchestrator-
 * dlq` for the audit-log-backed dead-letter history.
 */
export const LATEST_FAILED_JOBS_PER_QUEUE = 10;

/**
 * Per-queue read timeout in ms. If BullMQ's `getJobCounts` or `getJobs`
 * hasn't resolved in this window, the queue's row degrades to an
 * "unreachable" marker rather than blocking the whole page render.
 */
export const PER_QUEUE_TIMEOUT_MS = 2_000;

export interface BullmqQueueCounts {
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
  paused: number;
  prioritized: number;
  'waiting-children': number;
}

export interface BullmqLatestFailedJob {
  jobId: string | null;
  attemptsMade: number;
  failedAt: Date | null;
  /** Truncated to FAILED_REASON_TRUNCATE_CHARS (S131 hygiene). */
  truncatedError: string;
}

export interface BullmqQueueRow {
  name: string;
  counts: BullmqQueueCounts;
  latestFailed: BullmqLatestFailedJob[];
  /**
   * Whether the queue's `meta:paused` flag is set (i.e. `queue.pause()` was
   * called and `queue.resume()` has NOT been called since). Distinct from
   * `counts.paused`, which is the count of jobs in the explicitly-paused
   * list. The page-side renderer picks Pause vs Resume button conditionally
   * on this flag (S132).
   */
  queuePaused: boolean;
}

export interface BullmqQueueUnreachableRow {
  name: string;
  unreachable: true;
  /** Truncated error message describing why the read failed. */
  error: string;
}

export type BullmqQueueResult = BullmqQueueRow | BullmqQueueUnreachableRow;

export interface BullmqQueueState {
  queues: BullmqQueueResult[];
  lastReadAt: Date;
  /**
   * Surfaces top-level connection failure (e.g. REDIS_URL unset, Redis
   * itself unreachable). When non-null, the page renders an error banner
   * and `queues` is empty.
   */
  connectionError: string | null;
}

export interface LoadBullmqQueueStateOpts {
  /** Override the canonical queue list (for integration tests). */
  queueNames?: readonly string[];
  /** Override REDIS_URL (for integration tests using REDIS_URL_TEST). */
  redisUrl?: string;
  /** Override the BullMQ key prefix (for tests with isolated keyspaces). */
  prefix?: string;
  /** Override the per-queue timeout (for tests that need a longer window). */
  timeoutPerQueueMs?: number;
}

/**
 * Pure exported predicate used by the page to decide "is this row a healthy
 * queue read?". TS narrowing helper.
 */
export function isBullmqQueueRow(r: BullmqQueueResult): r is BullmqQueueRow {
  return !('unreachable' in r);
}

/**
 * Pure exported helper for the KEY-MATERIAL-LOGGING-STYLE truncation. Direct
 * unit tested.
 */
export function truncateFailedReason(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const s = String(raw);
  if (s.length <= FAILED_REASON_TRUNCATE_CHARS) return s;
  return `${s.slice(0, FAILED_REASON_TRUNCATE_CHARS)}… (truncated)`;
}

/**
 * Wrap a promise with a per-queue timeout. Resolves with `{ kind: 'ok',
 * value }` on success or `{ kind: 'timeout' | 'error', message }` on
 * failure. Never throws.
 */
async function withQueueTimeout<T>(
  p: Promise<T>,
  timeoutMs: number
): Promise<{ kind: 'ok'; value: T } | { kind: 'timeout' | 'error'; message: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutP = new Promise<{ kind: 'timeout'; message: string }>((resolve) => {
      timer = setTimeout(
        () => resolve({ kind: 'timeout', message: `read timed out after ${timeoutMs}ms` }),
        timeoutMs
      );
    });
    const winner = await Promise.race([
      p.then<{ kind: 'ok'; value: T }>((value) => ({ kind: 'ok', value })),
      timeoutP,
    ]);
    if (winner.kind === 'ok') return winner;
    return winner;
  } catch (err) {
    return {
      kind: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readOneQueue(opts: {
  name: string;
  connection: Redis;
  prefix: string;
  timeoutMs: number;
}): Promise<BullmqQueueResult> {
  const queue = new Queue(opts.name, { connection: opts.connection, prefix: opts.prefix });
  try {
    const [countsResult, failedResult, pausedResult] = await Promise.all([
      withQueueTimeout(
        queue.getJobCounts(
          'waiting',
          'active',
          'completed',
          'failed',
          'delayed',
          'paused',
          'prioritized',
          'waiting-children'
        ),
        opts.timeoutMs
      ),
      withQueueTimeout(
        queue.getJobs(['failed'], 0, LATEST_FAILED_JOBS_PER_QUEUE - 1),
        opts.timeoutMs
      ),
      // S132 — meta:paused flag for the Pause/Resume render decision on the
      // mutation surface. Wrapped in the same per-queue timeout as the other
      // reads so a hiccup here can't crash the page.
      withQueueTimeout(queue.isPaused(), opts.timeoutMs),
    ]);

    if (countsResult.kind !== 'ok') {
      return {
        name: opts.name,
        unreachable: true,
        error: truncateFailedReason(countsResult.message),
      };
    }
    if (failedResult.kind !== 'ok') {
      return {
        name: opts.name,
        unreachable: true,
        error: truncateFailedReason(failedResult.message),
      };
    }
    if (pausedResult.kind !== 'ok') {
      return {
        name: opts.name,
        unreachable: true,
        error: truncateFailedReason(pausedResult.message),
      };
    }

    const counts: BullmqQueueCounts = {
      waiting: Number(countsResult.value.waiting ?? 0),
      active: Number(countsResult.value.active ?? 0),
      completed: Number(countsResult.value.completed ?? 0),
      failed: Number(countsResult.value.failed ?? 0),
      delayed: Number(countsResult.value.delayed ?? 0),
      paused: Number(countsResult.value.paused ?? 0),
      prioritized: Number(countsResult.value.prioritized ?? 0),
      'waiting-children': Number(countsResult.value['waiting-children'] ?? 0),
    };

    const latestFailed: BullmqLatestFailedJob[] = failedResult.value.map((job) => ({
      jobId: typeof job.id === 'string' ? job.id : null,
      attemptsMade: Number(job.attemptsMade ?? 0),
      failedAt: typeof job.finishedOn === 'number' ? new Date(job.finishedOn) : null,
      truncatedError: truncateFailedReason(job.failedReason),
    }));

    return { name: opts.name, counts, latestFailed, queuePaused: pausedResult.value === true };
  } finally {
    try {
      await queue.close();
    } catch {
      // best-effort
    }
  }
}

/**
 * Read the current BullMQ state across all 8 orchestrator queues. Per-queue
 * timeouts + per-queue "unreachable" fallback keep the page resilient under
 * Redis hiccups.
 *
 * MUST be invoked from a Server Component / Server Action / route handler —
 * relies on `process.env.REDIS_URL` (or the explicit override) to construct
 * the per-request IORedis connection. Throws-via-graceful return only if
 * REDIS_URL is unset.
 */
export async function loadBullmqQueueState(
  opts: LoadBullmqQueueStateOpts = {}
): Promise<BullmqQueueState> {
  const lastReadAt = new Date();
  const queueNames = opts.queueNames ?? ORCHESTRATOR_QUEUE_NAMES;
  const prefix = opts.prefix ?? getBullPrefix();
  const timeoutPerQueueMs = opts.timeoutPerQueueMs ?? PER_QUEUE_TIMEOUT_MS;
  const redisUrl = opts.redisUrl ?? process.env.REDIS_URL;

  if (!redisUrl) {
    return {
      queues: [],
      lastReadAt,
      connectionError: 'REDIS_URL is not set (worker dormant / staging unprovisioned).',
    };
  }

  let connection: Redis;
  try {
    connection = new IORedis(redisUrl, {
      maxRetriesPerRequest: null,
      lazyConnect: false,
    });
  } catch (err) {
    return {
      queues: [],
      lastReadAt,
      connectionError: truncateFailedReason(err instanceof Error ? err.message : String(err)),
    };
  }

  try {
    const queues = await Promise.all(
      queueNames.map((name) =>
        readOneQueue({ name, connection, prefix, timeoutMs: timeoutPerQueueMs })
      )
    );
    return { queues, lastReadAt, connectionError: null };
  } finally {
    try {
      await connection.quit();
    } catch {
      // best-effort
    }
  }
}
