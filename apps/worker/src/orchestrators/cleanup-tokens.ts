/**
 * apps/worker/src/orchestrators/cleanup-tokens.ts
 *
 * S100 — N=2 SCHEDULER-CRON-TRIGGERED ORCHESTRATOR (carry-94 closure). The
 * FIRST scheduler-cron-triggered orchestrator with a full per-effect audit
 * cascade + DLQ. Distinct from S69 brand-os-stale-sweep (the N=1 scheduler-
 * cron consumer) which is a dispatcher-only — sweeps stale rows + enqueues
 * per-target jobs WITHOUT its own per-effect audit cascade.
 *
 * Per-job lifecycle (3 idempotent DELETE effects in sequence):
 *
 *   (0) cleanup_expired_account_security_tokens — DELETE redeemed rows past
 *       the 90d cutoff.
 *   (1) cleanup_old_used_recovery_codes — DELETE used 2FA recovery codes past
 *       the 365d cutoff.
 *   (2) cleanup_old_email_otp_codes — two-bucket sweep (expired-unconsumed
 *       past 1d + consumed past 90d).
 *
 * Per-step audit_log rows (clones S90 shape):
 *   - orchestrator.cleanup_tokens.<effect>.ok      payload: {idempotencyKey,
 *                                                    stepIdx, effectName,
 *                                                    durationMs, attemptNumber,
 *                                                    deletedRows, cutoffIso,
 *                                                    retentionDays}
 *   - orchestrator.cleanup_tokens.<effect>.failed  payload: same + underlying
 *
 * Job-level audit_log rows:
 *   - orchestrator.cleanup_tokens.completed  payload: {idempotencyKey,
 *                                              totalDurationMs,
 *                                              totalDeletedRows,
 *                                              perStepOutcomes[]}
 *   - orchestrator.cleanup_tokens.dead_letter (written by cleanup-tokens-dlq.ts)
 *
 * Retention windows: derived from CLEANUP_TOKENS_*_RETENTION_DAYS constants
 * exported by @client/shared/queue.ts. Cutoffs computed at handler-start from
 * job.data.triggerTimestampMs (NOT worker-side Date.now()) so a worker-side
 * delay between scheduler-enqueue + handler-pickup does not shift the windows.
 *
 * Cross-tenant scope: cleanup-tokens runs on adminScopedQuery (tenant-scope
 * bypass per the schema-adjacent helpers' contract). The 3 effects span
 * @TenantScoped tables (account_security_tokens, user_2fa_recovery_codes,
 * user_2fa_email_otp_secrets) but operate on retention-windowed metadata, not
 * tenant data — admin context is appropriate. Cross-tenant blast is bounded
 * (it's a sweep across all tenants, but the WHERE filters restrict to
 * expired/used rows past retention).
 */

import * as Sentry from '@sentry/node';
import { logger } from '@client/shared';
import type { CleanupTokensJobData } from '@client/shared';
import {
  CLEANUP_TOKENS_ACCOUNT_SECURITY_RETENTION_DAYS,
  CLEANUP_TOKENS_EMAIL_OTP_CONSUMED_RETENTION_DAYS,
  CLEANUP_TOKENS_EMAIL_OTP_EXPIRED_RETENTION_DAYS,
  CLEANUP_TOKENS_RECOVERY_CODES_RETENTION_DAYS,
} from '@client/shared';
import {
  db,
  auditLog as auditLogTable,
  deleteExpiredRedeemedTokensOlderThan,
  deleteOldEmailOtpCodes,
  deleteOldUsedRecoveryCodesOlderThan,
} from '@client/db';

import {
  CLEANUP_TOKENS_TOTAL_STEPS,
  CleanupTokensEffectFailedError,
  type CleanupTokensEffectName,
} from './_lib/cleanup-tokens-errors';

export interface ProcessCleanupTokensJobOptions extends CleanupTokensJobData {
  /** BullMQ job id forwarded for log correlation. */
  jobId?: string | undefined;
  /** BullMQ attemptsMade for this job (1-based). */
  attemptNumber?: number;
}

export interface PerStepOutcome {
  stepIdx: number;
  effectName: CleanupTokensEffectName;
  durationMs: number;
  ok: true;
  deletedRows: number;
  cutoffIso: string;
  retentionDays: number;
  /**
   * Per-effect extra audit payload (S113). The email-OTP effect emits per-
   * bucket deletedExpiredRows + deletedConsumedRows; this field carries the
   * breakdown for admin observability + lifts through to the .completed
   * payload rollup. Empty for the single-bucket effects 0-2.
   */
  extraAuditPayload?: Record<string, unknown>;
}

export interface ProcessCleanupTokensJobResult {
  idempotencyKey: string;
  totalDurationMs: number;
  totalDeletedRows: number;
  perStepOutcomes: PerStepOutcome[];
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function computeCutoff(triggerTimestampMs: number, retentionDays: number): Date {
  return new Date(triggerTimestampMs - retentionDays * MS_PER_DAY);
}

/**
 * Process one cleanup-tokens job. Throws CleanupTokensEffectFailedError if
 * any step fails; BullMQ retries the WHOLE job up to 3 times total, after
 * which the dead-letter handler (cleanup-tokens-dlq.ts) fires.
 *
 * Re-running prior-successful effects on retry is safe: every effect's WHERE
 * filter is idempotent (terminal-state DELETE).
 */
export async function processCleanupTokensJob(
  opts: ProcessCleanupTokensJobOptions
): Promise<ProcessCleanupTokensJobResult> {
  const idempotencyKey = `cleanup-tokens:tick:${opts.triggerTimestampMs}`;
  const attemptNumber = opts.attemptNumber ?? 1;
  const jobStartedAt = Date.now();

  logger.info('orchestrator.cleanup_tokens.job.start', {
    job_id: opts.jobId,
    idempotency_key: idempotencyKey,
    trigger_timestamp_ms: opts.triggerTimestampMs,
    attempt_number: attemptNumber,
  });

  const perStepOutcomes: PerStepOutcome[] = [];

  // Step 0 — cleanup expired redeemed account_security_tokens (90d window).
  perStepOutcomes.push(
    await runEffect({
      idempotencyKey,
      stepIdx: 0,
      effectName: 'cleanup_expired_account_security_tokens',
      attemptNumber,
      jobId: opts.jobId,
      retentionDays: CLEANUP_TOKENS_ACCOUNT_SECURITY_RETENTION_DAYS,
      cutoff: computeCutoff(
        opts.triggerTimestampMs,
        CLEANUP_TOKENS_ACCOUNT_SECURITY_RETENTION_DAYS
      ),
      fn: async (cutoff) => {
        const outcome = await deleteExpiredRedeemedTokensOlderThan({ cutoff });
        if (!outcome.ok) {
          throw outcome.error instanceof Error
            ? outcome.error
            : new Error(String(outcome.error ?? 'unknown DB error'));
        }
        return { deletedRows: outcome.deletedRows };
      },
    })
  );

  // Step 1 — cleanup used user_2fa_recovery_codes (365d window).
  perStepOutcomes.push(
    await runEffect({
      idempotencyKey,
      stepIdx: 1,
      effectName: 'cleanup_old_used_recovery_codes',
      attemptNumber,
      jobId: opts.jobId,
      retentionDays: CLEANUP_TOKENS_RECOVERY_CODES_RETENTION_DAYS,
      cutoff: computeCutoff(opts.triggerTimestampMs, CLEANUP_TOKENS_RECOVERY_CODES_RETENTION_DAYS),
      fn: async (cutoff) => {
        const outcome = await deleteOldUsedRecoveryCodesOlderThan({ cutoff });
        if (!outcome.ok) {
          throw outcome.error instanceof Error
            ? outcome.error
            : new Error(String(outcome.error ?? 'unknown DB error'));
        }
        return { deletedRows: outcome.deletedRows };
      },
    })
  );

  // Step 2 — cleanup user_2fa_email_otp_secrets via two-bucket sweep.
  // The `cutoff` field captures the EXPIRED bucket (1d, aggressive); the
  // CONSUMED bucket (90d) flows through extraAuditPayload. The aggregate
  // `deletedRows` is expired + consumed for the .completed payload rollup;
  // the per-bucket breakdown lives in extraAuditPayload for admin
  // observability per S113 Wave 5 Q-batch sign-off.
  const emailOtpExpiredCutoff = computeCutoff(
    opts.triggerTimestampMs,
    CLEANUP_TOKENS_EMAIL_OTP_EXPIRED_RETENTION_DAYS
  );
  const emailOtpConsumedCutoff = computeCutoff(
    opts.triggerTimestampMs,
    CLEANUP_TOKENS_EMAIL_OTP_CONSUMED_RETENTION_DAYS
  );
  perStepOutcomes.push(
    await runEffect({
      idempotencyKey,
      stepIdx: 2,
      effectName: 'cleanup_old_email_otp_codes',
      attemptNumber,
      jobId: opts.jobId,
      retentionDays: CLEANUP_TOKENS_EMAIL_OTP_EXPIRED_RETENTION_DAYS,
      cutoff: emailOtpExpiredCutoff,
      fn: async () => {
        const outcome = await deleteOldEmailOtpCodes({
          expiredCutoff: emailOtpExpiredCutoff,
          consumedCutoff: emailOtpConsumedCutoff,
        });
        if (!outcome.ok) {
          throw outcome.error instanceof Error
            ? outcome.error
            : new Error(String(outcome.error ?? 'unknown DB error'));
        }
        return {
          deletedRows: outcome.deletedExpiredRows + outcome.deletedConsumedRows,
          extraAuditPayload: {
            deletedExpiredRows: outcome.deletedExpiredRows,
            deletedConsumedRows: outcome.deletedConsumedRows,
            consumedCutoffIso: emailOtpConsumedCutoff.toISOString(),
            consumedRetentionDays: CLEANUP_TOKENS_EMAIL_OTP_CONSUMED_RETENTION_DAYS,
          },
        };
      },
    })
  );

  const totalDurationMs = Date.now() - jobStartedAt;
  const totalDeletedRows = perStepOutcomes.reduce((acc, o) => acc + o.deletedRows, 0);

  // Job-level completion audit row.
  await db.insert(auditLogTable).values({
    actionType: 'orchestrator.cleanup_tokens.completed',
    actorUserId: null,
    targetType: 'system',
    targetId: null,
    payloadJson: {
      idempotencyKey,
      jobId: opts.jobId ?? null,
      attemptNumber,
      totalSteps: CLEANUP_TOKENS_TOTAL_STEPS,
      totalDurationMs,
      totalDeletedRows,
      triggerTimestampMs: opts.triggerTimestampMs,
      perStepOutcomes: perStepOutcomes.map((o) => ({
        stepIdx: o.stepIdx,
        effectName: o.effectName,
        durationMs: o.durationMs,
        deletedRows: o.deletedRows,
        cutoffIso: o.cutoffIso,
        retentionDays: o.retentionDays,
        ...(o.extraAuditPayload ?? {}),
      })),
    },
    auditReason: `Cleanup-tokens orchestrator completed (attempt ${attemptNumber}; ${totalDurationMs}ms; ${totalDeletedRows} rows deleted across ${CLEANUP_TOKENS_TOTAL_STEPS} effects)`,
    createdAt: new Date(),
  });

  Sentry.addBreadcrumb({
    category: 'orchestrator.cleanup_tokens',
    level: 'info',
    message: `orchestrator.cleanup_tokens.completed idempotencyKey=${idempotencyKey} totalDurationMs=${totalDurationMs} totalDeletedRows=${totalDeletedRows}`,
    data: {
      idempotencyKey,
      jobId: opts.jobId,
      totalDurationMs,
      totalDeletedRows,
      attemptNumber,
    },
  });

  logger.info('orchestrator.cleanup_tokens.job.complete', {
    job_id: opts.jobId,
    idempotency_key: idempotencyKey,
    total_duration_ms: totalDurationMs,
    total_deleted_rows: totalDeletedRows,
    attempt_number: attemptNumber,
  });

  return { idempotencyKey, totalDurationMs, totalDeletedRows, perStepOutcomes };
}

// ---------------------------------------------------------------------------
// Per-effect executor — single source of truth for the per-effect audit shape
// across all 3 effects. Clones S90 close-cascade.runEffect.
// ---------------------------------------------------------------------------

interface RunEffectOpts {
  idempotencyKey: string;
  stepIdx: number;
  effectName: CleanupTokensEffectName;
  attemptNumber: number;
  jobId?: string;
  retentionDays: number;
  cutoff: Date;
  fn: (
    cutoff: Date
  ) => Promise<{ deletedRows: number; extraAuditPayload?: Record<string, unknown> }>;
}

async function runEffect(opts: RunEffectOpts): Promise<PerStepOutcome> {
  const stepStartedAt = Date.now();
  const cutoffIso = opts.cutoff.toISOString();
  try {
    const stepResult = await opts.fn(opts.cutoff);
    const durationMs = Date.now() - stepStartedAt;
    const outcome: PerStepOutcome = {
      stepIdx: opts.stepIdx,
      effectName: opts.effectName,
      durationMs,
      ok: true,
      deletedRows: stepResult.deletedRows,
      cutoffIso,
      retentionDays: opts.retentionDays,
      ...(stepResult.extraAuditPayload ? { extraAuditPayload: stepResult.extraAuditPayload } : {}),
    };

    await db.insert(auditLogTable).values({
      actionType: `orchestrator.cleanup_tokens.${opts.effectName}.ok`,
      actorUserId: null,
      targetType: 'system',
      targetId: null,
      payloadJson: {
        idempotencyKey: opts.idempotencyKey,
        stepIdx: opts.stepIdx,
        effectName: opts.effectName,
        attemptNumber: opts.attemptNumber,
        durationMs,
        deletedRows: stepResult.deletedRows,
        cutoffIso,
        retentionDays: opts.retentionDays,
        ...(stepResult.extraAuditPayload ?? {}),
      },
      auditReason: `cleanup-tokens step ${opts.stepIdx} (${opts.effectName}) ok — ${stepResult.deletedRows} rows deleted (cutoff=${cutoffIso}; retention=${opts.retentionDays}d; attempt ${opts.attemptNumber})`,
      createdAt: new Date(),
    });

    Sentry.addBreadcrumb({
      category: 'orchestrator.cleanup_tokens',
      level: 'info',
      message: `cleanup_tokens.${opts.effectName}.ok stepIdx=${opts.stepIdx} durationMs=${durationMs} deletedRows=${stepResult.deletedRows} attempt=${opts.attemptNumber}`,
      data: {
        idempotencyKey: opts.idempotencyKey,
        jobId: opts.jobId,
        deletedRows: stepResult.deletedRows,
      },
    });

    logger.info(`orchestrator.cleanup_tokens.${opts.effectName}.ok`, {
      job_id: opts.jobId,
      step_idx: opts.stepIdx,
      duration_ms: durationMs,
      attempt_number: opts.attemptNumber,
      deleted_rows: stepResult.deletedRows,
      cutoff_iso: cutoffIso,
      retention_days: opts.retentionDays,
    });

    return outcome;
  } catch (err) {
    const durationMs = Date.now() - stepStartedAt;
    const underlying = err instanceof Error ? err.message : String(err);

    // Per-effect failed audit row written BEFORE re-throw so the trail
    // survives even if BullMQ's failed-event listener has a follow-up issue.
    await db
      .insert(auditLogTable)
      .values({
        actionType: `orchestrator.cleanup_tokens.${opts.effectName}.failed`,
        actorUserId: null,
        targetType: 'system',
        targetId: null,
        payloadJson: {
          idempotencyKey: opts.idempotencyKey,
          stepIdx: opts.stepIdx,
          effectName: opts.effectName,
          attemptNumber: opts.attemptNumber,
          durationMs,
          cutoffIso,
          retentionDays: opts.retentionDays,
          underlying,
        },
        auditReason: `cleanup-tokens step ${opts.stepIdx} (${opts.effectName}) FAILED on attempt ${opts.attemptNumber}: ${underlying}`,
        createdAt: new Date(),
      })
      .catch((auditErr) => {
        logger.error('orchestrator.cleanup_tokens.audit_failed_write_failed', {
          job_id: opts.jobId,
          step_idx: opts.stepIdx,
          original_error: underlying,
          audit_error: auditErr instanceof Error ? auditErr.message : String(auditErr),
        });
      });

    Sentry.addBreadcrumb({
      category: 'orchestrator.cleanup_tokens',
      level: 'error',
      message: `cleanup_tokens.${opts.effectName}.failed stepIdx=${opts.stepIdx} attempt=${opts.attemptNumber} underlying=${underlying}`,
      data: { idempotencyKey: opts.idempotencyKey, jobId: opts.jobId },
    });

    Sentry.captureException(err, {
      tags: { area: 'orchestrator.cleanup_tokens', effect: opts.effectName },
      extra: {
        idempotencyKey: opts.idempotencyKey,
        jobId: opts.jobId,
        stepIdx: opts.stepIdx,
        attemptNumber: opts.attemptNumber,
      },
    });

    logger.error(`orchestrator.cleanup_tokens.${opts.effectName}.failed`, {
      job_id: opts.jobId,
      step_idx: opts.stepIdx,
      attempt_number: opts.attemptNumber,
      duration_ms: durationMs,
      error: underlying,
    });

    throw new CleanupTokensEffectFailedError(
      opts.stepIdx,
      opts.effectName,
      underlying,
      opts.attemptNumber
    );
  }
}
