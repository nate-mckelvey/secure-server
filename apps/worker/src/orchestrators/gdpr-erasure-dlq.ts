/**
 * apps/worker/src/orchestrators/gdpr-erasure-dlq.ts
 *
 * S91 — dead-letter handler for the GDPR full-erasure orchestrator.
 *
 * S121 — refactored to use `createDeadLetterHandler` from the shared
 * factory at `_lib/dlq-handler-factory.ts` (N=7 helper-builder-factory
 * class extension). External signature unchanged.
 *
 * @see apps/worker/src/orchestrators/_lib/dlq-handler-factory.ts
 */

import type { GdprEraseUserJobData } from '@client/shared';

import { createDeadLetterHandler } from './_lib/dlq-handler-factory';
import type { DeadLetterHandlerOpts } from './_lib/dlq-handler-factory';

export type GdprEraseUserDeadLetterOpts = DeadLetterHandlerOpts<GdprEraseUserJobData>;

export const handleGdprEraseUserDeadLetter = createDeadLetterHandler<GdprEraseUserJobData>({
  area: 'orchestrator.gdpr_erasure.dead_letter',
  actionType: 'orchestrator.gdpr_erasure.dead_letter',
  sentryCategory: 'orchestrator.gdpr_erasure',
  resolveTarget: (jobData) => ({
    targetType: 'user',
    targetId: jobData.userId,
    actorUserId: jobData.actorUserId,
  }),
  buildIdempotencyKey: (jobData) => `gdpr-erasure:${jobData.userId}:${jobData.triggerTimestampMs}`,
  buildPayload: ({ jobData, idempotencyKey, jobId, attemptsMade, lastError }) => ({
    idempotencyKey,
    userId: jobData.userId,
    jobId,
    attemptsMade,
    lastError,
    requestSource: jobData.requestSource,
  }),
  buildEmailSubject: (jobData) => `[CRITICAL] gdpr-erasure DLQ: user #${jobData.userId}`,
  buildEmailBody: ({ jobData, idempotencyKey, jobId, attemptsMade, lastError }) =>
    [
      `[CRITICAL] gdpr-erasure orchestrator dead-lettered.`,
      ``,
      `User: #${jobData.userId}`,
      `Request source: ${jobData.requestSource}`,
      `Idempotency key: ${idempotencyKey}`,
      `BullMQ job id: ${jobId ?? '(unset)'}`,
      `Attempts made: ${attemptsMade}`,
      ``,
      `Last error:`,
      `  ${lastError}`,
      ``,
      `Inspect: /admin/users/${jobData.userId}`,
      `Audit trail: SELECT * FROM audit_log WHERE target_type='user' AND target_id=${jobData.userId} AND action_type LIKE 'orchestrator.gdpr_erasure.%' ORDER BY id DESC LIMIT 50;`,
      ``,
      `Re-trigger manually: re-run the GDPR full-erasure action from the admin UI.`,
      `(idempotency key changes per trigger moment so a fresh cascade enqueues cleanly).`,
    ].join('\n'),
  buildEmailTags: (jobData, idempotencyKey) => ({
    cascade_idempotency_key: idempotencyKey.replace(/[^a-zA-Z0-9_-]/g, '_'),
    cascade_kind: 'gdpr_erasure_dlq',
    user_id: String(jobData.userId),
  }),
  buildLoggerFields: (jobData) => ({
    user_id: jobData.userId,
    actor_user_id: jobData.actorUserId,
    request_source: jobData.requestSource,
  }),
  buildSentryExtra: (jobData) => ({ userId: jobData.userId }),
  buildAuditReason: ({ jobData, attemptsMade, lastError }) =>
    `GDPR-erasure cascade dead-lettered for user ${jobData.userId} after ${attemptsMade} attempts (source=${jobData.requestSource}): ${lastError}`,
});
