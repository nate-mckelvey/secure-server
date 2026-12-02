/**
 * apps/scheduler/jobs/cleanup-tokens.ts
 *
 * S100 — N=2 SCHEDULER-CRON-TRIGGERED ORCHESTRATOR CLASS CONSUMER (carry-94
 * closure). N=1 is S69 brand-os-stale-sweep (dispatcher-only); N=2 is THIS
 * (dispatcher → BullMQ → worker handler with full per-effect audit cascade
 * + DLQ).
 *
 * Schedule: 02:30 ET daily (registered in crons.ts). Offset 30 min from
 * brand-os-stale-sweep (02:00 ET Sunday) to spread DB load.
 *
 * Per-tick behavior:
 *   1. Dormancy gate — REDIS_URL unset → log + return. Inherits the brand-os-
 *      stale-sweep dormancy contract: the cron stays active in code; nothing
 *      to enqueue without Redis. Next tomorrow's tick re-checks; no DB hit
 *      issued in dormant mode.
 *   2. Stamp triggerTimestampMs = Date.now() once. The worker derives all
 *      retention-window cutoff dates from this single timestamp (NOT from
 *      worker-side Date.now()) so a worker-side delay between enqueue +
 *      pickup does not shift the retention windows mid-tick.
 *   3. enqueueCleanupTokens({triggerTimestampMs}). The worker handler runs
 *      the 3 idempotent DELETE effects with the full S90 per-effect audit
 *      cascade + DLQ.
 *   4. S134 — on successful enqueue, write one
 *      `cron.cleanup_tokens.completed` audit_log row. Payload summary-only
 *      (no raw token data; only the idempotencyKey + jobId + durationMs)
 *      per S88 / KEY-MATERIAL-LOGGING-STYLE-DEFENSE. On enqueue failure,
 *      NO audit row is written — the existing throw propagates to withGuards
 *      which writes `cron.error` instead; tomorrow's tick re-tries.
 *
 * Idempotency:
 *   BullMQ-level via deterministic `jobId = cleanup-tokens:tick:<triggerTimestampMs>`
 *   (3-segment shape — S117 hotfix; BullMQ validates colon-bearing jobIds must
 *   split into exactly 3 segments).
 *   Concurrent enqueues within the same millisecond (extreme edge case)
 *   dedupe. Daily cadence guarantees adequate spacing in practice.
 *
 * Failure-mode semantics:
 *   Enqueue throws → propagate to `withGuards` in crons.ts → logged at
 *   `cron.error`; the cron stays scheduled. Next tomorrow's tick re-tries.
 *   The 3 DELETE effects' idempotency (terminal-state WHERE filters) means
 *   a missed tick OR a worker-side mid-cascade crash is recoverable: the
 *   next tick picks up where the prior left off.
 *
 * Why scheduler-cron (not BullMQ repeatable jobs) per S100 Q-batch sign-off:
 *   Established pattern in the codebase. Matches brand-os-stale-sweep shape.
 *   The scheduler enqueues to BullMQ; the worker runs the work. No new npm
 *   dep. The TZ is America/New_York (set in PM2 ecosystem.config.js); the
 *   cron expression '30 2 * * *' fires at 02:30 ET regardless of DST.
 *
 * NO 'server-only' IMPORT (S63 codification — apps/scheduler is NOT a Next.js
 * process). NO @sentry/node import directly (the @client/shared modules handle
 * their own Sentry tagging; the scheduler's withGuards wrapper handles cron-
 * level errors).
 */

import {
  adminScopedQuery,
  buildCleanupTokensIdempotencyKey,
  enqueueCleanupTokens,
  logger,
} from '@client/shared';
import { auditLog as auditLogTable, db } from '@client/db';

export async function runCleanupTokensSweep(): Promise<void> {
  if (!process.env.REDIS_URL) {
    logger.warn('cleanup_tokens_sweep.dormant.no_redis_url', {
      note:
        'REDIS_URL unset. Cleanup-tokens cron stays inert until Redis is ' +
        'provisioned on the scheduler host AND the env var is set. Next ' +
        'daily tick re-checks; no DB write issued in dormant mode.',
    });
    return;
  }

  const triggerTimestampMs = Date.now();
  const idempotencyKey = buildCleanupTokensIdempotencyKey({ triggerTimestampMs });

  let jobId: string;
  try {
    jobId = await enqueueCleanupTokens({ triggerTimestampMs });
    logger.info('cleanup_tokens_sweep.enqueued', {
      idempotency_key: idempotencyKey,
      job_id: jobId,
      trigger_timestamp_ms: triggerTimestampMs,
    });
  } catch (err) {
    // Per withGuards in crons.ts: re-throw so the cron-level error path
    // (logger.error + cron.error log) fires. The cron stays scheduled;
    // tomorrow's tick re-tries. NO audit row written on this path (the
    // cron.error log + Sentry breadcrumb are the forensic trail).
    logger.error('cleanup_tokens_sweep.enqueue_failed', {
      idempotency_key: idempotencyKey,
      trigger_timestamp_ms: triggerTimestampMs,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  await writeCronCompletedAuditRow({
    triggerTimestampMs,
    idempotencyKey,
    jobId,
  });
}

interface WriteCronCompletedAuditRowOpts {
  triggerTimestampMs: number;
  idempotencyKey: string;
  jobId: string;
}

async function writeCronCompletedAuditRow(opts: WriteCronCompletedAuditRowOpts): Promise<void> {
  const durationMs = Date.now() - opts.triggerTimestampMs;
  await adminScopedQuery('cron.cleanup_tokens.completed.audit_write', async () =>
    db.insert(auditLogTable).values({
      actionType: 'cron.cleanup_tokens.completed',
      actorUserId: null,
      targetType: 'system',
      targetId: null,
      payloadJson: {
        triggerTimestampMs: opts.triggerTimestampMs,
        durationMs,
        idempotencyKey: opts.idempotencyKey,
        jobId: opts.jobId,
        phase: '2',
        itemRef: 'P15-65f',
      },
      auditReason: `Cleanup-tokens cron tick completed at ${new Date(opts.triggerTimestampMs).toISOString()} (jobId=${opts.jobId} durationMs=${durationMs})`,
      createdAt: new Date(opts.triggerTimestampMs),
    })
  );
}
