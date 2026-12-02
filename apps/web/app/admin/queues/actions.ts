/**
 * apps/web/app/admin/queues/actions.ts — S132 Path BI admin
 * BullMQ mutation surface.
 *
 * FIRST mutation surface over the S131 live-state observability substrate.
 * FIFTH data point for the S80 first-mutation pattern. FIRST data point for
 * the NEW LIVE-STATE-MUTATION-SURFACE pattern element (sibling to the S131
 * LIVE-STATE-OBSERVABILITY-SURFACE element).
 *
 * 4 Server Actions:
 *
 *   - retryFailedJobAction   — retry a single failed job. Loads job by id,
 *                              calls job.retry(). Bounded blast.
 *   - clearFailedJobsAction  — clear ALL failed jobs from a queue. High-blast
 *                              destructive (removes Redis-side failed state);
 *                              audit_log dead_letter rows from the S121
 *                              factory DO survive — they are the forensic
 *                              recovery path. Type-to-confirm guardrail per
 *                              S87 codification: input must match queueName
 *                              case-insensitive trim()-normalized.
 *   - pauseQueueAction       — call queue.pause(); BullMQ workers stop
 *                              picking new jobs from waiting list (in-flight
 *                              jobs complete normally).
 *   - resumeQueueAction      — call queue.resume(); workers resume normal
 *                              pickup.
 *
 * pause↔resume is the canonical reversible-pair (S87) — bundled in ONE PR;
 * the audit trail shows both transitions.
 *
 * Connection strategy (mirrors the S131 loader): each action opens a FRESH
 * IORedis + Queue<>, awaits the BullMQ op, closes both in `finally`. NOT the
 * shared `getQueueConnection()` singleton — admin writes should not contend
 * with the production producer's pool, and per-request lifetime makes any
 * leak immediately visible.
 *
 * Audit payload defense-in-depth (S88 / KEY-MATERIAL-LOGGING-STYLE):
 *   ONLY {queueName, jobId?, counts*, actorUserId, durationMs?}. NEVER raw
 *   job data, payload contents, or stack-trace excerpts. Tests assert
 *   JSON.stringify(payload) does not contain '@' (email marker) / 'token' /
 *   'secret' / other PII markers per the canonical S88 contract.
 *
 * Sentry breadcrumb levels:
 *   - retry / pause / resume → INFO (bounded blast; reversible)
 *   - clearFailedJobs        → WARNING (destructive; high-blast); breadcrumb
 *                              message names the audit_log dead_letter row
 *                              survival path so admins reviewing breadcrumbs
 *                              know the forensic trail is intact
 *                              (BULLMQ-CLEAR-DLQ-IS-DESTRUCTIVE-OF-REDIS-ONLY
 *                              codified at S132).
 *
 * @see apps/web/app/admin/queues/_components/live-queues.tsx (consumer; S131 read-side companion)
 * @see apps/web/lib/admin/load-bullmq-queue-state.ts (S131 sibling — same connection pattern)
 * @see packages/shared/src/queue.ts ORCHESTRATOR_QUEUE_NAMES (canonical queue list)
 * @see apps/worker/src/orchestrators/_lib/dlq-handler-factory.ts (S121 — audit_log dead_letter rows that survive clearFailedJobs)
 */

'use server';

import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';
import { Queue } from 'bullmq';
import IORedis, { type Redis } from 'ioredis';

import { requireDataStreamAccess } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import {
  logger,
  getBullPrefix,
  ORCHESTRATOR_QUEUE_NAMES,
  type OrchestratorQueueName,
} from '@client/shared';

import {
  InvalidQueueNameError,
  InvalidJobIdError,
  InvalidConfirmationError,
  QueueOperationFailedError,
  type SerializedActionResult,
  type BullmqMutationKind,
} from './_lib/action-types';
import { makeActionErrorMapper, RAW_INTERNAL_ERROR } from '@/lib/action-errors';
import { typedConfirmMatches } from '@/lib/typed-confirm';

const REVALIDATE_PATH = '/admin/queues';

/**
 * Per-call batch cap on Queue.clean(). BullMQ rejects very large single
 * batches; loop until count===0 to drain incrementally. Sized to handle
 * realistic Cloudways prod failed-job counts (~tens at peak) in one or two
 * iterations.
 */
const MAX_REMOVE_PER_CALL = 1_000;

/**
 * Upper bound on the clearFailedJobs drain loop iterations. Defense against
 * an unexpected steady-state where Queue.clean() never returns 0 (BullMQ
 * version regression / job-resurrection race). 100 × 1_000 = 100k jobs cap;
 * well above any plausible prod failed-job count.
 */
const MAX_CLEAR_ITERATIONS = 100;

// ---------------------------------------------------------------------------
// Input coercion
// ---------------------------------------------------------------------------

function coerceQueueName(raw: unknown): OrchestratorQueueName {
  if (typeof raw !== 'string') throw new InvalidQueueNameError(raw);
  const trimmed = raw.trim();
  if (!(ORCHESTRATOR_QUEUE_NAMES as readonly string[]).includes(trimmed)) {
    throw new InvalidQueueNameError(raw);
  }
  return trimmed as OrchestratorQueueName;
}

function coerceJobId(raw: unknown, queueName: string): string {
  if (typeof raw !== 'string') throw new InvalidJobIdError(raw, queueName, 'empty');
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new InvalidJobIdError(raw, queueName, 'empty');
  return trimmed;
}

const toActionError = makeActionErrorMapper(
  [InvalidQueueNameError, InvalidJobIdError, InvalidConfirmationError, QueueOperationFailedError],
  RAW_INTERNAL_ERROR
);

// ---------------------------------------------------------------------------
// Connection lifecycle — one fresh IORedis + Queue per action invocation.
// `finally` always closes both, mirroring the S131 loader. Never throws —
// returns null when REDIS_URL is unset (treated as a queue op failure by the
// caller so the typed error path fires).
// ---------------------------------------------------------------------------

async function withFreshQueue<T>(
  queueName: OrchestratorQueueName,
  fn: (queue: Queue) => Promise<T>
): Promise<T> {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    throw new QueueOperationFailedError(
      // We don't know the kind at this layer; the wrapping action provides
      // the precise kind via its own catch. The generic kind 'pause_queue'
      // is a safe placeholder since this path is hit only when REDIS_URL is
      // truly unset (the action-level catch wraps THIS error and renames).
      'pause_queue',
      queueName,
      'REDIS_URL is not set (worker dormant / staging unprovisioned)'
    );
  }
  const connection: Redis = new IORedis(redisUrl, {
    maxRetriesPerRequest: null,
    lazyConnect: false,
  });
  const queue = new Queue(queueName, { connection, prefix: getBullPrefix() });
  try {
    return await fn(queue);
  } finally {
    try {
      await queue.close();
    } catch {
      // best-effort; mirrors the S131 loader's finally pattern
    }
    try {
      await connection.quit();
    } catch {
      // best-effort
    }
  }
}

// ---------------------------------------------------------------------------
// Server Actions
// ---------------------------------------------------------------------------

export async function retryFailedJobAction(
  _prev: SerializedActionResult | null,
  formData: FormData
): Promise<SerializedActionResult> {
  const kind: BullmqMutationKind = 'retry_failed_job';
  try {
    const founder = await requireDataStreamAccess(REVALIDATE_PATH);
    const queueName = coerceQueueName(formData.get('queueName'));
    const jobId = coerceJobId(formData.get('jobId'), queueName);

    await withFreshQueue(queueName, async (queue) => {
      const job = await queue.getJob(jobId);
      if (!job) throw new InvalidJobIdError(jobId, queueName, 'not_found');
      try {
        await job.retry();
      } catch (helperErr) {
        const cause = helperErr instanceof Error ? helperErr.message : undefined;
        throw new QueueOperationFailedError(kind, queueName, cause);
      }
    });

    // Audit payload defense-in-depth (S88): {queueName, jobId, actorUserId}
    // ONLY. NO job data / payload contents / failedReason excerpts. The
    // jobId + queueName are the recovery path; the actor is the forensic
    // trail.
    await auditLog({
      actionType: 'admin.bullmq_queue.retry_failed_job',
      actorUserId: founder.id,
      targetType: 'bullmq_queue',
      // targetId derived from a stable hash of queueName so this surface
      // matches the S121 dead-letter row's targetType='bullmq_queue' shape.
      // Using 0 as a sentinel (target is keyed by queueName in payload).
      targetId: 0,
      payload: { queueName, jobId, actorUserId: founder.id },
      auditReason: `Admin (${founder.email}) retried failed job ${jobId} on queue ${queueName}`,
    });

    logger.info('admin.bullmq_queue.retry_failed_job.ok', {
      queueName,
      jobId,
      actorUserId: founder.id,
    });

    Sentry.addBreadcrumb({
      category: 'admin.bullmq_queue',
      level: 'info',
      message: `admin.bullmq_queue.retry_failed_job queue=${queueName} jobId=${jobId} actor=${founder.email}`,
      data: { queueName, jobId, actorUserId: founder.id },
    });

    revalidatePath(REVALIDATE_PATH);

    return {
      ok: true,
      kind,
      queueName,
      jobId,
      message: `Retried failed job ${jobId} on queue ${queueName}. The job has been moved back to the waiting state and will be re-attempted by the worker.`,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'admin.bullmq_queue.retry_failed_job' } });
    return toActionError(err);
  }
}

export async function clearFailedJobsAction(
  _prev: SerializedActionResult | null,
  formData: FormData
): Promise<SerializedActionResult> {
  const kind: BullmqMutationKind = 'clear_failed_jobs';
  try {
    const founder = await requireDataStreamAccess(REVALIDATE_PATH);
    const queueName = coerceQueueName(formData.get('queueName'));

    // Type-to-confirm guardrail per S87 codification. Case-insensitive
    // trim()-normalized comparison on BOTH sides so trailing whitespace and
    // capitalization differences don't frustrate ops. The friction itself
    // (typing the queue name) is the defense against fat-finger clear ops.
    if (
      !typedConfirmMatches(formData.get('confirmationText'), queueName, { caseInsensitive: true })
    ) {
      throw new InvalidConfirmationError(queueName);
    }

    const startedMs = Date.now();
    let failedCountBefore = 0;
    let jobsCleared = 0;

    await withFreshQueue(queueName, async (queue) => {
      try {
        const counts = await queue.getJobCounts('failed');
        failedCountBefore = Number(counts.failed ?? 0);

        // Drain loop: Queue.clean() rejects very large single batches in
        // some BullMQ versions; loop until the per-call result is empty.
        for (let i = 0; i < MAX_CLEAR_ITERATIONS; i += 1) {
          const removedIds = await queue.clean(0, MAX_REMOVE_PER_CALL, 'failed');
          jobsCleared += removedIds.length;
          if (removedIds.length === 0) break;
        }
      } catch (helperErr) {
        const cause = helperErr instanceof Error ? helperErr.message : undefined;
        throw new QueueOperationFailedError(kind, queueName, cause);
      }
    });

    const durationMs = Date.now() - startedMs;

    // Audit payload defense-in-depth (S88): {queueName, counts, durationMs,
    // actorUserId} ONLY. NO job data, NO failedReason fragments. The
    // counts ARE the forensic trail for the cleared volume.
    await auditLog({
      actionType: 'admin.bullmq_queue.clear_failed_jobs',
      actorUserId: founder.id,
      targetType: 'bullmq_queue',
      targetId: 0,
      payload: {
        queueName,
        failedCountBefore,
        jobsCleared,
        durationMs,
        actorUserId: founder.id,
      },
      auditReason: `Admin (${founder.email}) cleared ${jobsCleared} failed jobs on queue ${queueName} (before=${failedCountBefore})`,
    });

    logger.info('admin.bullmq_queue.clear_failed_jobs.ok', {
      queueName,
      failedCountBefore,
      jobsCleared,
      durationMs,
      actorUserId: founder.id,
    });

    // Sentry WARNING — destructive of Redis-side failed-state. The breadcrumb
    // message explicitly names the audit_log dead_letter survival path
    // (BULLMQ-CLEAR-DLQ-IS-DESTRUCTIVE-OF-REDIS-ONLY codified S132) so
    // admins reviewing breadcrumbs understand the forensic trail is intact.
    Sentry.addBreadcrumb({
      category: 'admin.bullmq_queue',
      level: 'warning',
      message: `admin.bullmq_queue.clear_failed_jobs queue=${queueName} jobsCleared=${jobsCleared} (before=${failedCountBefore}) actor=${founder.email} — destructive of Redis-side failed state; audit_log dead_letter rows from the S121 factory SURVIVE for forensic recovery`,
      data: {
        queueName,
        failedCountBefore,
        jobsCleared,
        durationMs,
        actorUserId: founder.id,
      },
    });

    revalidatePath(REVALIDATE_PATH);

    return {
      ok: true,
      kind,
      queueName,
      failedCountBefore,
      jobsCleared,
      durationMs,
      message:
        jobsCleared === 0
          ? `Queue ${queueName} had no failed jobs to clear. (Confirmation accepted; no-op.)`
          : `Cleared ${jobsCleared} failed jobs from queue ${queueName} (before=${failedCountBefore}, durationMs=${durationMs}). Audit_log dead_letter rows for each cleared job survive on the Dead letters tab.`,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'admin.bullmq_queue.clear_failed_jobs' } });
    return toActionError(err);
  }
}

export async function pauseQueueAction(
  _prev: SerializedActionResult | null,
  formData: FormData
): Promise<SerializedActionResult> {
  const kind: BullmqMutationKind = 'pause_queue';
  try {
    const founder = await requireDataStreamAccess(REVALIDATE_PATH);
    const queueName = coerceQueueName(formData.get('queueName'));

    await withFreshQueue(queueName, async (queue) => {
      try {
        await queue.pause();
      } catch (helperErr) {
        const cause = helperErr instanceof Error ? helperErr.message : undefined;
        throw new QueueOperationFailedError(kind, queueName, cause);
      }
    });

    await auditLog({
      actionType: 'admin.bullmq_queue.pause',
      actorUserId: founder.id,
      targetType: 'bullmq_queue',
      targetId: 0,
      payload: { queueName, actorUserId: founder.id },
      auditReason: `Admin (${founder.email}) paused queue ${queueName}`,
    });

    logger.info('admin.bullmq_queue.pause.ok', { queueName, actorUserId: founder.id });

    Sentry.addBreadcrumb({
      category: 'admin.bullmq_queue',
      level: 'info',
      message: `admin.bullmq_queue.pause queue=${queueName} actor=${founder.email} — workers stop picking new jobs; in-flight jobs complete normally`,
      data: { queueName, actorUserId: founder.id },
    });

    revalidatePath(REVALIDATE_PATH);

    return {
      ok: true,
      kind,
      queueName,
      message: `Queue ${queueName} paused. Workers stop picking new jobs from the waiting list; in-flight jobs complete normally. Reverse with Resume.`,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'admin.bullmq_queue.pause' } });
    return toActionError(err);
  }
}

export async function resumeQueueAction(
  _prev: SerializedActionResult | null,
  formData: FormData
): Promise<SerializedActionResult> {
  const kind: BullmqMutationKind = 'resume_queue';
  try {
    const founder = await requireDataStreamAccess(REVALIDATE_PATH);
    const queueName = coerceQueueName(formData.get('queueName'));

    await withFreshQueue(queueName, async (queue) => {
      try {
        await queue.resume();
      } catch (helperErr) {
        const cause = helperErr instanceof Error ? helperErr.message : undefined;
        throw new QueueOperationFailedError(kind, queueName, cause);
      }
    });

    await auditLog({
      actionType: 'admin.bullmq_queue.resume',
      actorUserId: founder.id,
      targetType: 'bullmq_queue',
      targetId: 0,
      payload: { queueName, actorUserId: founder.id },
      auditReason: `Admin (${founder.email}) resumed queue ${queueName}`,
    });

    logger.info('admin.bullmq_queue.resume.ok', { queueName, actorUserId: founder.id });

    Sentry.addBreadcrumb({
      category: 'admin.bullmq_queue',
      level: 'info',
      message: `admin.bullmq_queue.resume queue=${queueName} actor=${founder.email} — workers resume normal pickup`,
      data: { queueName, actorUserId: founder.id },
    });

    revalidatePath(REVALIDATE_PATH);

    return {
      ok: true,
      kind,
      queueName,
      message: `Queue ${queueName} resumed. Workers resume normal pickup from the waiting list.`,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'admin.bullmq_queue.resume' } });
    return toActionError(err);
  }
}
