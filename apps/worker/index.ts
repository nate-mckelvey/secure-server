/**
 * apps/worker/index.ts
 *
 * BullMQ worker entry point.
 *
 * Two boot modes, picked at start by `process.env.REDIS_URL`:
 *
 *   1. Dormant (REDIS_URL unset) — log a warning and fall through to a
 *      60s heartbeat. PM2 keeps the process alive with `autorestart: true`.
 *      When operations sets `REDIS_URL` on the hosting panel and runs
 *      `pm2 reload ecosystem.config.js --update-env`, the process restarts
 *      with the new env and falls through to the active branch.
 *
 *   2. Active (REDIS_URL set) — instantiate the BullMQ Workers below.
 *      SIGTERM / SIGINT trigger a graceful shutdown
 *      (worker.close → connection.quit → exit 0).
 *
 * Chassis queues:
 *   - cleanup-tokens: daily token-hygiene cascade (scheduler-cron-triggered).
 *   - gdpr-erasure:   admin-triggered user-erasure cascade.
 *
 * Client-specific queues (e.g. integration ingestion jobs) register here
 * following the same Worker + 'failed'→DLQ-on-final-failure shape.
 */

import 'dotenv/config';
import { Worker, type Job } from 'bullmq';
import {
  logger,
  getQueueConnection,
  getBullPrefix,
  GDPR_ERASURE_QUEUE_NAME,
  CLEANUP_TOKENS_QUEUE_NAME,
  type GdprEraseUserJobData,
  type CleanupTokensJobData,
} from '@client/shared';

import { processGdprEraseUserJob } from './src/orchestrators/gdpr-erasure';
import { handleGdprEraseUserDeadLetter } from './src/orchestrators/gdpr-erasure-dlq';
import { processCleanupTokensJob } from './src/orchestrators/cleanup-tokens';
import { handleCleanupTokensDeadLetter } from './src/orchestrators/cleanup-tokens-dlq';

logger.info('worker.entry', {
  pid: process.pid,
  node: process.version,
});

if (!process.env.REDIS_URL) {
  // Dormant boot. PM2 keeps the process alive on a heartbeat so the
  // autorestart loop stays happy; the next `pm2 reload` (after Redis env
  // is set) reboots into the active branch below.
  logger.warn('worker.dormant.no_redis_url', {
    note:
      'REDIS_URL unset. Worker stays heartbeat-only until Redis is provisioned ' +
      'AND the env var is set in the panel. After that, run `pm2 reload ' +
      'ecosystem.config.js --update-env` to activate the BullMQ Worker.',
  });
  // Heartbeat keeps PM2 from restart-looping a fast-exit. 60s is arbitrary;
  // shorter would just produce more log noise.
  setInterval(() => {
    /* heartbeat */
  }, 60_000);
} else {
  const connection = getQueueConnection();

  // ---- GDPR full-erasure orchestrator queue ----
  async function processGdprEraseUser(job: Job<GdprEraseUserJobData>): Promise<void> {
    await processGdprEraseUserJob({
      userId: job.data.userId,
      triggerTimestampMs: job.data.triggerTimestampMs,
      actorUserId: job.data.actorUserId,
      confirmedSubjectEmail: job.data.confirmedSubjectEmail,
      requestSource: job.data.requestSource,
      requestReference: job.data.requestReference,
      jobId: typeof job.id === 'string' ? job.id : undefined,
      attemptNumber: job.attemptsMade + 1,
    });
  }

  const gdprEraseUserWorker = new Worker<GdprEraseUserJobData>(
    GDPR_ERASURE_QUEUE_NAME,
    processGdprEraseUser,
    { connection, concurrency: 2, prefix: getBullPrefix() }
  );

  gdprEraseUserWorker.on('failed', (job, err) => {
    if (!job) {
      logger.error('worker.gdpr_erasure.failed_no_job', { error: err.message });
      return;
    }
    const maxAttempts = job.opts?.attempts ?? 1;
    const isFinalFailure = job.attemptsMade >= maxAttempts;
    logger.error('worker.gdpr_erasure.failed', {
      jobId: job.id,
      userId: job.data?.userId,
      actorUserId: job.data?.actorUserId,
      attemptsMade: job.attemptsMade,
      maxAttempts,
      isFinalFailure,
      error: err.message,
    });
    if (!isFinalFailure) return;
    void handleGdprEraseUserDeadLetter({
      jobData: job.data,
      jobId: typeof job.id === 'string' ? job.id : undefined,
      attemptsMade: job.attemptsMade,
      error: err,
    }).catch((dlqErr) => {
      logger.error('worker.gdpr_erasure.dead_letter_handler_threw', {
        jobId: job.id,
        userId: job.data?.userId,
        error: dlqErr instanceof Error ? dlqErr.message : String(dlqErr),
      });
    });
  });

  gdprEraseUserWorker.on('error', (err) => {
    logger.error('worker.gdpr_erasure.bullmq_error', { error: err.message });
  });

  logger.info('worker.bullmq.started', { queueName: GDPR_ERASURE_QUEUE_NAME });

  // ---- Cleanup-tokens orchestrator queue ----
  // Concurrency=1 (runs once per day; head-of-line blocking impossible at
  // that cadence). Idempotent DELETE effects; retries on failure; DLQ fires
  // on final failure ONLY.
  async function processCleanupTokens(job: Job<CleanupTokensJobData>): Promise<void> {
    await processCleanupTokensJob({
      triggerTimestampMs: job.data.triggerTimestampMs,
      jobId: typeof job.id === 'string' ? job.id : undefined,
      attemptNumber: job.attemptsMade + 1,
    });
  }

  const cleanupTokensWorker = new Worker<CleanupTokensJobData>(
    CLEANUP_TOKENS_QUEUE_NAME,
    processCleanupTokens,
    { connection, concurrency: 1, prefix: getBullPrefix() }
  );

  cleanupTokensWorker.on('failed', (job, err) => {
    if (!job) {
      logger.error('worker.cleanup_tokens.failed_no_job', { error: err.message });
      return;
    }
    const maxAttempts = job.opts?.attempts ?? 1;
    const isFinalFailure = job.attemptsMade >= maxAttempts;
    logger.error('worker.cleanup_tokens.failed', {
      jobId: job.id,
      triggerTimestampMs: job.data?.triggerTimestampMs,
      attemptsMade: job.attemptsMade,
      maxAttempts,
      isFinalFailure,
      error: err.message,
    });
    if (!isFinalFailure) return;
    void handleCleanupTokensDeadLetter({
      jobData: job.data,
      jobId: typeof job.id === 'string' ? job.id : undefined,
      attemptsMade: job.attemptsMade,
      error: err,
    }).catch((dlqErr) => {
      logger.error('worker.cleanup_tokens.dead_letter_handler_threw', {
        jobId: job.id,
        error: dlqErr instanceof Error ? dlqErr.message : String(dlqErr),
      });
    });
  });

  cleanupTokensWorker.on('error', (err) => {
    logger.error('worker.cleanup_tokens.bullmq_error', { error: err.message });
  });

  logger.info('worker.bullmq.started', { queueName: CLEANUP_TOKENS_QUEUE_NAME });

  // Graceful shutdown — drain in-flight jobs before exit. PM2 sends SIGINT
  // by default on `pm2 stop`; SIGTERM is the kill signal.
  async function shutdown(signal: string): Promise<void> {
    logger.info('worker.shutdown.begin', { signal });
    try {
      await Promise.all([gdprEraseUserWorker.close(), cleanupTokensWorker.close()]);
      logger.info('worker.shutdown.done', { signal });
      process.exit(0);
    } catch (err) {
      logger.error('worker.shutdown.error', {
        signal,
        error: err instanceof Error ? err.message : String(err),
      });
      process.exit(1);
    }
  }

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

process.on('unhandledRejection', (reason) => {
  logger.error('worker.unhandled_rejection', {
    reason: reason instanceof Error ? reason.message : String(reason),
  });
});
