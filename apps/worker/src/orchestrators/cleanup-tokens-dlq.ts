/**
 * apps/worker/src/orchestrators/cleanup-tokens-dlq.ts
 *
 * S100 — dead-letter handler for the cleanup-tokens orchestrator
 * (carry-94 closure). System-triggered cron with the SENTINEL target
 * shape: targetType='system', targetId=null, actorUserId=null. Exercises
 * the factory's resolveTarget null-path.
 *
 * S121 — refactored to use `createDeadLetterHandler` from the shared
 * factory at `_lib/dlq-handler-factory.ts` (N=7 helper-builder-factory
 * class extension). External signature unchanged.
 *
 * @see apps/worker/src/orchestrators/_lib/dlq-handler-factory.ts
 */

import type { CleanupTokensJobData } from '@client/shared';

import { createDeadLetterHandler } from './_lib/dlq-handler-factory';
import type { DeadLetterHandlerOpts } from './_lib/dlq-handler-factory';

export type CleanupTokensDeadLetterOpts = DeadLetterHandlerOpts<CleanupTokensJobData>;

export const handleCleanupTokensDeadLetter = createDeadLetterHandler<CleanupTokensJobData>({
  area: 'orchestrator.cleanup_tokens.dead_letter',
  actionType: 'orchestrator.cleanup_tokens.dead_letter',
  sentryCategory: 'orchestrator.cleanup_tokens',
  resolveTarget: () => ({
    targetType: 'system',
    targetId: null,
    actorUserId: null,
  }),
  buildIdempotencyKey: (jobData) => `cleanup-tokens:tick:${jobData.triggerTimestampMs}`,
  buildPayload: ({ jobData, idempotencyKey, jobId, attemptsMade, lastError }) => ({
    idempotencyKey,
    triggerTimestampMs: jobData.triggerTimestampMs,
    jobId,
    attemptsMade,
    lastError,
  }),
  buildEmailSubject: (jobData) =>
    `[CRITICAL] cleanup-tokens cron DLQ: cleanup-tokens:tick:${jobData.triggerTimestampMs}`,
  buildEmailBody: ({ jobData, idempotencyKey, jobId, attemptsMade, lastError }) => {
    const triggerTimestampIso = new Date(jobData.triggerTimestampMs).toISOString();
    return [
      `[CRITICAL] cleanup-tokens daily cron dead-lettered.`,
      ``,
      `Idempotency key: ${idempotencyKey}`,
      `Trigger timestamp: ${triggerTimestampIso} (epoch ms ${jobData.triggerTimestampMs})`,
      `BullMQ job id: ${jobId ?? '(unset)'}`,
      `Attempts made: ${attemptsMade}`,
      ``,
      `Last error:`,
      `  ${lastError}`,
      ``,
      `Recovery: the cron is scheduled daily at 02:30 ET (America/New_York).`,
      `Tomorrow's tick will re-try automatically. Each DELETE effect is idempotent`,
      `(terminal-state WHERE filter) so re-running the cascade on a partially-`,
      `cleaned table is safe.`,
      ``,
      `Force a run manually:`,
      `  pnpm dlx tsx apps/worker/src/orchestrators/cleanup-tokens.ts`,
      ``,
      `Audit trail:`,
      `  SELECT * FROM audit_log`,
      `  WHERE action_type LIKE 'orchestrator.cleanup_tokens.%'`,
      `    AND JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.idempotencyKey')) = '${idempotencyKey}'`,
      `  ORDER BY id DESC LIMIT 50;`,
      ``,
      `Admin observability:`,
      `  /admin/queues?tab=dead-letters&cascadeKind=cleanup_tokens`,
    ].join('\n');
  },
  buildEmailTags: (_jobData, idempotencyKey) => ({
    cascade_idempotency_key: idempotencyKey.replace(/[^a-zA-Z0-9_-]/g, '_'),
    cascade_kind: 'cleanup_tokens_dlq',
  }),
  buildLoggerFields: (jobData) => ({
    trigger_timestamp_ms: jobData.triggerTimestampMs,
  }),
  buildSentryExtra: () => ({}),
  buildAuditReason: ({ attemptsMade, lastError }) =>
    `Cleanup-tokens orchestrator dead-lettered after ${attemptsMade} attempts: ${lastError}`,
});
