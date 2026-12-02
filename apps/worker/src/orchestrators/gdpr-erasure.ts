/**
 * apps/worker/src/orchestrators/gdpr-erasure.ts
 *
 * S91 — THIRD admin-triggered orchestrator class clone over the canonical
 * S90 close-cascade pattern. Regulated-data cascade variant for GDPR
 * Article 17 / CCPA §1798.105 erasure requests.
 *
 * S92 — back-filled steps 0 + 1 from SKIPPED to ACTIVE per migration 0025
 * (chat_messages.deleted_at + agent_invocations.deleted_at columns now
 * exist). All 4 effects are ACTIVE.
 *
 * Per-job lifecycle (4 effects in sequence):
 *
 *   (0) cascade_soft_delete_chat_messages — UPDATE chat_messages SET
 *       deleted_at=NOW() WHERE chat_session_id IN (SELECT id FROM
 *       chat_sessions WHERE owner_user_id=?) AND role='user' AND deleted_at
 *       IS NULL. Idempotent via the IS NULL filter. The role='user' filter
 *       narrows to user-authored turns per GDPR Article 17 canonical
 *       interpretation (assistant / system / tool turns weren't authored
 *       by the user and stay attached to the conversation thread). Uses
 *       chat_sessions.owner_user_id JOIN (S92 Q4 sign-off — JOIN + role
 *       filter; no explicit chat_messages.author_user_id column added).
 *
 *   (1) cascade_soft_delete_agent_invocations — UPDATE agent_invocations
 *       SET deleted_at=NOW() WHERE user_id=? AND deleted_at IS NULL.
 *       Idempotent. The userId FK already exists on agent_invocations;
 *       the deleted_at column is the S92 addition.
 *
 *   (2) accelerate_audit_log_redaction — UPDATE audit_log SET
 *       redacted_at=NOW() WHERE target_type='user' AND target_id=userId
 *       AND redacted_at IS NULL. Idempotent via the IS NULL filter.
 *       (Note: the original brief also called for nulling PII fields in
 *       payload_json; doing that idempotently + safely from app code
 *       requires JSON_REPLACE / JSON_REMOVE per-key surgery which is brittle
 *       and varies by what the row actually carries. The canonical daily-
 *       redaction-cron is the only consumer of payload_json redaction; the
 *       S91 acceleration just marks redactedAt=NOW() so the cron's NEXT
 *       run picks the rows up at its existing payload-redaction pass. This
 *       keeps the orchestrator surface narrow + leaves the JSON surgery in
 *       its canonical home. Documented as carry from S91.)
 *
 *   (3) send_gdpr_completion_email — Resend SDK call via the shared
 *       sendEmail helper through the GDPR-completion-specific wrapper.
 *       Recipient is confirmedSubjectEmail captured PRE-redaction (S91
 *       element 3).
 *
 * Per-effect + job-level audit_log + Sentry breadcrumbs follow the S90
 * convention. totalSteps reported as 4.
 */

import * as Sentry from '@sentry/node';
import { adminScopedQuery, logger } from '@client/shared';
import type { GdprEraseUserJobData } from '@client/shared';
import {
  db,
  auditLog as auditLogTable,
  chatMessages,
  chatSessions,
  agentInvocations,
  and,
  deleteAllEmailOtpCodesByUserId,
  deleteAllPushSubscriptionsByUserId,
  deleteAllRecoveryCodesByUserId,
  deleteAllTrustedDevicesByUserId,
  deleteAllWebauthnCredentialsByUserId,
  disableActiveUser2faSecretByUserId,
  eq,
  inArray,
  isNull,
} from '@client/db';

import {
  GDPR_ERASURE_TOTAL_STEPS,
  GdprErasureEffectFailedError,
  GdprCompletionEmailSendFailedError,
  type GdprErasureEffectName,
} from './_lib/gdpr-erasure-errors';
import { sendGdprCompletionEmail } from './_lib/send-gdpr-completion-email';

export interface ProcessGdprEraseUserJobOptions extends GdprEraseUserJobData {
  jobId?: string | undefined;
  attemptNumber?: number;
}

export interface PerStepOutcome {
  stepIdx: number;
  effectName: GdprErasureEffectName;
  durationMs: number;
  ok: true;
  rowsAffected?: number;
  providerMessageId?: string | null;
  skippedReason?: string;
}

export interface ProcessGdprEraseUserJobResult {
  idempotencyKey: string;
  totalDurationMs: number;
  perStepOutcomes: PerStepOutcome[];
}

export async function processGdprEraseUserJob(
  opts: ProcessGdprEraseUserJobOptions
): Promise<ProcessGdprEraseUserJobResult> {
  const idempotencyKey = `gdpr-erasure:${opts.userId}:${opts.triggerTimestampMs}`;
  const attemptNumber = opts.attemptNumber ?? 1;
  const jobStartedAt = Date.now();

  logger.info('orchestrator.gdpr_erasure.job.start', {
    job_id: opts.jobId,
    user_id: opts.userId,
    actor_user_id: opts.actorUserId,
    idempotency_key: idempotencyKey,
    attempt_number: attemptNumber,
    request_source: opts.requestSource,
  });

  const perStepOutcomes: PerStepOutcome[] = [];

  // Step 0 — cascade_soft_delete_chat_messages — ACTIVE (S92 back-fill).
  // UPDATE chat_messages SET deleted_at=NOW() WHERE chat_session_id IN
  // (SELECT id FROM chat_sessions WHERE owner_user_id=?) AND role='user'
  // AND deleted_at IS NULL. Idempotent via the IS NULL filter; the
  // role='user' filter narrows to user-authored turns per GDPR Article 17.
  perStepOutcomes.push(
    await runEffect({
      idempotencyKey,
      stepIdx: 0,
      effectName: 'cascade_soft_delete_chat_messages',
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      attemptNumber,
      jobId: opts.jobId,
      fn: async () => {
        const now = new Date();
        const result = await adminScopedQuery(
          'orchestrator.gdpr_erasure.cascade_soft_delete_chat_messages',
          async () =>
            db
              .update(chatMessages)
              .set({ deletedAt: now })
              .where(
                and(
                  inArray(
                    chatMessages.chatSessionId,
                    db
                      .select({ id: chatSessions.id })
                      .from(chatSessions)
                      .where(eq(chatSessions.ownerUserId, opts.userId))
                  ),
                  eq(chatMessages.role, 'user'),
                  isNull(chatMessages.deletedAt)
                )
              )
        );
        const rowsAffected = extractAffectedRows(result);
        return { rowsAffected };
      },
    })
  );

  // Step 1 — cascade_soft_delete_agent_invocations — ACTIVE (S92 back-fill).
  // UPDATE agent_invocations SET deleted_at=NOW() WHERE user_id=? AND
  // deleted_at IS NULL. Idempotent via the IS NULL filter.
  perStepOutcomes.push(
    await runEffect({
      idempotencyKey,
      stepIdx: 1,
      effectName: 'cascade_soft_delete_agent_invocations',
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      attemptNumber,
      jobId: opts.jobId,
      fn: async () => {
        const now = new Date();
        const result = await adminScopedQuery(
          'orchestrator.gdpr_erasure.cascade_soft_delete_agent_invocations',
          async () =>
            db
              .update(agentInvocations)
              .set({ deletedAt: now })
              .where(
                and(eq(agentInvocations.userId, opts.userId), isNull(agentInvocations.deletedAt))
              )
        );
        const rowsAffected = extractAffectedRows(result);
        return { rowsAffected };
      },
    })
  );

  // Step 2 — accelerate_audit_log_redaction. UPDATE audit_log SET
  // redactedAt=NOW() WHERE target_type='user' AND target_id=? AND
  // redactedAt IS NULL. Idempotent via IS NULL filter.
  perStepOutcomes.push(
    await runEffect({
      idempotencyKey,
      stepIdx: 2,
      effectName: 'accelerate_audit_log_redaction',
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      attemptNumber,
      jobId: opts.jobId,
      fn: async () => {
        const now = new Date();
        const result = await adminScopedQuery(
          'orchestrator.gdpr_erasure.accelerate_audit_log_redaction',
          async () =>
            db
              .update(auditLogTable)
              .set({ redactedAt: now })
              .where(
                and(
                  eq(auditLogTable.targetType, 'user'),
                  eq(auditLogTable.targetId, opts.userId),
                  isNull(auditLogTable.redactedAt)
                )
              )
        );
        const rowsAffected = extractAffectedRows(result);
        return { rowsAffected };
      },
    })
  );

  // Step 3 — S99 — soft_delete_user_2fa_secrets. Sets disabled_at on the
  // active user_2fa_secrets row (if any). Idempotent: re-running on an
  // already-erased user matches 0 rows via the isNull(disabled_at) filter
  // inside the helper. Distinct from cascade_soft_delete_chat_messages
  // (different table, different schema-adjacent helper, but same soft-
  // delete-then-retain semantics).
  perStepOutcomes.push(
    await runEffect({
      idempotencyKey,
      stepIdx: 3,
      effectName: 'soft_delete_user_2fa_secrets',
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      attemptNumber,
      jobId: opts.jobId,
      fn: async () => {
        const now = new Date();
        const outcome = await disableActiveUser2faSecretByUserId({
          userId: opts.userId,
          disabledAt: now,
        });
        if (!outcome.ok) {
          throw outcome.error instanceof Error
            ? outcome.error
            : new Error('disable_user_2fa_secret.persist_failed');
        }
        return { rowsAffected: outcome.disabledRows };
      },
    })
  );

  // Step 4 — S99 — delete_user_2fa_recovery_codes. Hard-deletes ALL rows
  // (both used + unused) per S99 Q4 sign-off — non-PII rows; the audit_log
  // dangling-codeId pattern matches S91 codification for soft-deleted
  // references. Idempotent via affectedRows=0 on retry.
  perStepOutcomes.push(
    await runEffect({
      idempotencyKey,
      stepIdx: 4,
      effectName: 'delete_user_2fa_recovery_codes',
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      attemptNumber,
      jobId: opts.jobId,
      fn: async () => {
        const outcome = await deleteAllRecoveryCodesByUserId(opts.userId);
        if (!outcome.ok) {
          throw outcome.error instanceof Error
            ? outcome.error
            : new Error('delete_all_recovery_codes.persist_failed');
        }
        return { rowsAffected: outcome.deletedRows };
      },
    })
  );

  // Step 5 — S102 — delete_user_2fa_webauthn_credentials. Hard-deletes ALL
  // active + soft-deleted webauthn credential rows for the user per Q9
  // sign-off (clones the step-4 recovery_codes shape; non-PII rows;
  // idempotent via affectedRows=0 on retry). Closes carry-91 (in tandem
  // with the rest of S102).
  perStepOutcomes.push(
    await runEffect({
      idempotencyKey,
      stepIdx: 5,
      effectName: 'delete_user_2fa_webauthn_credentials',
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      attemptNumber,
      jobId: opts.jobId,
      fn: async () => {
        const outcome = await deleteAllWebauthnCredentialsByUserId(opts.userId);
        if (!outcome.ok) {
          throw outcome.error instanceof Error
            ? outcome.error
            : new Error('delete_all_webauthn_credentials.persist_failed');
        }
        return { rowsAffected: outcome.deletedRows };
      },
    })
  );

  // Step 6 — S103 — delete_user_trusted_devices. Hard-deletes ALL active +
  // soft-deleted trusted-device rows for the user. Clones the step-5
  // webauthn shape (non-PII rows; idempotent via affectedRows=0 on retry).
  // Closes carry-92 (in tandem with the rest of S103). Codifies "GDPR
  // cascade clears ALL 2FA-class members" at N=3 (TOTP secret + recovery
  // codes + WebAuthn credentials + Trusted devices).
  perStepOutcomes.push(
    await runEffect({
      idempotencyKey,
      stepIdx: 6,
      effectName: 'delete_user_trusted_devices',
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      attemptNumber,
      jobId: opts.jobId,
      fn: async () => {
        const outcome = await deleteAllTrustedDevicesByUserId(opts.userId);
        if (!outcome.ok) {
          throw outcome.error instanceof Error
            ? outcome.error
            : new Error('delete_all_trusted_devices.persist_failed');
        }
        return { rowsAffected: outcome.deletedRows };
      },
    })
  );

  // Step 7 — S105 — delete_user_2fa_push_subscriptions. Hard-deletes ALL
  // active + soft-deleted push subscription rows for the user. Clones the
  // step-5 webauthn + step-6 trusted-device shapes (non-PII rows; idempotent
  // via affectedRows=0 on retry). Codifies "GDPR cascade clears ALL 2FA-
  // class members" at N=4 — PRODUCTION-CANONICAL (TOTP secret + recovery
  // codes + WebAuthn credentials + Trusted devices + Push subscriptions).
  perStepOutcomes.push(
    await runEffect({
      idempotencyKey,
      stepIdx: 7,
      effectName: 'delete_user_2fa_push_subscriptions',
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      attemptNumber,
      jobId: opts.jobId,
      fn: async () => {
        const outcome = await deleteAllPushSubscriptionsByUserId(opts.userId);
        if (!outcome.ok) {
          throw outcome.error instanceof Error
            ? outcome.error
            : new Error('delete_all_push_subscriptions.persist_failed');
        }
        return { rowsAffected: outcome.deletedRows };
      },
    })
  );

  // Step 8 — S113 — delete_user_2fa_email_otp_codes. Hard-deletes ALL email-
  // OTP secret rows (pending + consumed + expired) for the user. Clones the
  // step-5 webauthn + step-6 trusted-device + step-7 push shapes (non-PII
  // rows; idempotent via affectedRows=0 on retry). Codifies "GDPR cascade
  // clears ALL 2FA-class members" at N=5 — FUNCTIONAL CLOSURE for the 2FA
  // enrollment class (TOTP secret + recovery codes + WebAuthn + Trusted-
  // device + Push + Email-OTP). The FK ON DELETE CASCADE on
  // user_2fa_email_otp_secrets.user_id already drops rows when users.id is
  // hard-deleted; the explicit step is defense-in-depth + makes the cascade
  // audit trail visible per S99 codification.
  perStepOutcomes.push(
    await runEffect({
      idempotencyKey,
      stepIdx: 8,
      effectName: 'delete_user_2fa_email_otp_codes',
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      attemptNumber,
      jobId: opts.jobId,
      fn: async () => {
        const outcome = await deleteAllEmailOtpCodesByUserId(opts.userId);
        if (!outcome.ok) {
          throw outcome.error instanceof Error
            ? outcome.error
            : new Error('delete_all_email_otp_codes.persist_failed');
        }
        return { rowsAffected: outcome.deletedRows };
      },
    })
  );

  // Step 9 — send_gdpr_completion_email. Recipient is confirmedSubjectEmail
  // from the job payload (captured BEFORE step 2 marked audit_log rows for
  // redaction; the S91 element 3 pattern). Step bumped from 7 to 8 at S105;
  // bumped from 8 to 9 at S113 (after delete_user_2fa_email_otp_codes
  // inserted as step 8).
  perStepOutcomes.push(
    await runEffect({
      idempotencyKey,
      stepIdx: 9,
      effectName: 'send_gdpr_completion_email',
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      attemptNumber,
      jobId: opts.jobId,
      fn: async () => {
        const sendResult = await sendGdprCompletionEmail({
          userId: opts.userId,
          confirmedSubjectEmail: opts.confirmedSubjectEmail,
          idempotencyKey,
          triggerTimestampMs: opts.triggerTimestampMs,
          requestReference: opts.requestReference,
        });
        return { providerMessageId: sendResult.providerMessageId };
      },
    })
  );

  const totalDurationMs = Date.now() - jobStartedAt;

  await db.insert(auditLogTable).values({
    actionType: 'orchestrator.gdpr_erasure.completed',
    actorUserId: opts.actorUserId,
    targetType: 'user',
    targetId: opts.userId,
    payloadJson: {
      idempotencyKey,
      userId: opts.userId,
      jobId: opts.jobId ?? null,
      attemptNumber,
      totalSteps: GDPR_ERASURE_TOTAL_STEPS,
      totalDurationMs,
      requestSource: opts.requestSource,
      perStepOutcomes: perStepOutcomes.map(serializeOutcomeForAudit),
    },
    auditReason: `GDPR-erasure cascade completed for user ${opts.userId} (source=${opts.requestSource}; attempt ${attemptNumber}; ${totalDurationMs}ms)`,
    createdAt: new Date(),
  });

  Sentry.addBreadcrumb({
    category: 'orchestrator.gdpr_erasure',
    level: 'warning',
    message: `orchestrator.gdpr_erasure.completed userId=${opts.userId} idempotencyKey=${idempotencyKey} totalDurationMs=${totalDurationMs} attemptNumber=${attemptNumber} requestSource=${opts.requestSource}`,
    data: {
      userId: opts.userId,
      idempotencyKey,
      jobId: opts.jobId,
      totalDurationMs,
      attemptNumber,
      requestSource: opts.requestSource,
    },
  });

  logger.info('orchestrator.gdpr_erasure.job.complete', {
    job_id: opts.jobId,
    user_id: opts.userId,
    idempotency_key: idempotencyKey,
    total_duration_ms: totalDurationMs,
    attempt_number: attemptNumber,
  });

  return { idempotencyKey, totalDurationMs, perStepOutcomes };
}

// ---------------------------------------------------------------------------
// Per-effect executor — mirror of S90 close-cascade runEffect
// ---------------------------------------------------------------------------

interface RunEffectOpts {
  idempotencyKey: string;
  stepIdx: number;
  effectName: GdprErasureEffectName;
  userId: number;
  actorUserId: number;
  attemptNumber: number;
  jobId?: string;
  fn: () => Promise<{
    rowsAffected?: number;
    providerMessageId?: string | null;
    skippedReason?: string;
  }>;
}

async function runEffect(opts: RunEffectOpts): Promise<PerStepOutcome> {
  const stepStartedAt = Date.now();
  try {
    const stepResult = await opts.fn();
    const durationMs = Date.now() - stepStartedAt;
    const outcome: PerStepOutcome = {
      stepIdx: opts.stepIdx,
      effectName: opts.effectName,
      durationMs,
      ok: true,
      ...(stepResult.rowsAffected !== undefined ? { rowsAffected: stepResult.rowsAffected } : {}),
      ...(stepResult.providerMessageId !== undefined
        ? { providerMessageId: stepResult.providerMessageId }
        : {}),
      ...(stepResult.skippedReason !== undefined
        ? { skippedReason: stepResult.skippedReason }
        : {}),
    };

    // Per-effect .ok audit row. Defense-in-depth: EXCLUDES confirmedSubject-
    // Email (that's the auditor-required field on the synchronous .started
    // row at the Server Action layer; per-effect rows carry providerMessageId
    // as the audit-trail proxy for the email send).
    await db.insert(auditLogTable).values({
      actionType: `orchestrator.gdpr_erasure.${opts.effectName}.ok`,
      actorUserId: opts.actorUserId,
      targetType: 'user',
      targetId: opts.userId,
      payloadJson: {
        idempotencyKey: opts.idempotencyKey,
        stepIdx: opts.stepIdx,
        effectName: opts.effectName,
        userId: opts.userId,
        attemptNumber: opts.attemptNumber,
        durationMs,
        ...(stepResult.rowsAffected !== undefined ? { rowsAffected: stepResult.rowsAffected } : {}),
        ...(stepResult.providerMessageId !== undefined
          ? { providerMessageId: stepResult.providerMessageId }
          : {}),
        ...(stepResult.skippedReason !== undefined
          ? { skippedReason: stepResult.skippedReason }
          : {}),
      },
      auditReason: `gdpr-erasure step ${opts.stepIdx} (${opts.effectName}) ok for user ${opts.userId} (attempt ${opts.attemptNumber}${stepResult.skippedReason ? `; skipped: ${stepResult.skippedReason}` : ''})`,
      createdAt: new Date(),
    });

    Sentry.addBreadcrumb({
      category: 'orchestrator.gdpr_erasure',
      level: 'info',
      message: `gdpr_erasure.${opts.effectName}.ok userId=${opts.userId} stepIdx=${opts.stepIdx} durationMs=${durationMs} attempt=${opts.attemptNumber}`,
      data: {
        userId: opts.userId,
        idempotencyKey: opts.idempotencyKey,
        jobId: opts.jobId,
      },
    });

    logger.info(`orchestrator.gdpr_erasure.${opts.effectName}.ok`, {
      job_id: opts.jobId,
      user_id: opts.userId,
      step_idx: opts.stepIdx,
      duration_ms: durationMs,
      attempt_number: opts.attemptNumber,
      rows_affected: stepResult.rowsAffected,
      provider_message_id: stepResult.providerMessageId,
      skipped_reason: stepResult.skippedReason,
    });

    return outcome;
  } catch (err) {
    const durationMs = Date.now() - stepStartedAt;
    const underlying = err instanceof Error ? err.message : String(err);

    await db
      .insert(auditLogTable)
      .values({
        actionType: `orchestrator.gdpr_erasure.${opts.effectName}.failed`,
        actorUserId: opts.actorUserId,
        targetType: 'user',
        targetId: opts.userId,
        payloadJson: {
          idempotencyKey: opts.idempotencyKey,
          stepIdx: opts.stepIdx,
          effectName: opts.effectName,
          userId: opts.userId,
          attemptNumber: opts.attemptNumber,
          durationMs,
          underlying,
          ...(err instanceof GdprCompletionEmailSendFailedError ? { emailKind: err.kind } : {}),
        },
        auditReason: `gdpr-erasure step ${opts.stepIdx} (${opts.effectName}) FAILED for user ${opts.userId} (attempt ${opts.attemptNumber}): ${underlying}`,
        createdAt: new Date(),
      })
      .catch((auditErr) => {
        logger.error('orchestrator.gdpr_erasure.audit_failed_write_failed', {
          job_id: opts.jobId,
          user_id: opts.userId,
          step_idx: opts.stepIdx,
          original_error: underlying,
          audit_error: auditErr instanceof Error ? auditErr.message : String(auditErr),
        });
      });

    Sentry.addBreadcrumb({
      category: 'orchestrator.gdpr_erasure',
      level: 'error',
      message: `gdpr_erasure.${opts.effectName}.failed userId=${opts.userId} stepIdx=${opts.stepIdx} attempt=${opts.attemptNumber} underlying=${underlying}`,
      data: {
        userId: opts.userId,
        idempotencyKey: opts.idempotencyKey,
        jobId: opts.jobId,
      },
    });

    Sentry.captureException(err, {
      tags: {
        area: 'orchestrator.gdpr_erasure',
        effect: opts.effectName,
      },
      extra: {
        userId: opts.userId,
        idempotencyKey: opts.idempotencyKey,
        jobId: opts.jobId,
        stepIdx: opts.stepIdx,
        attemptNumber: opts.attemptNumber,
      },
    });

    logger.error(`orchestrator.gdpr_erasure.${opts.effectName}.failed`, {
      job_id: opts.jobId,
      user_id: opts.userId,
      step_idx: opts.stepIdx,
      attempt_number: opts.attemptNumber,
      duration_ms: durationMs,
      error: underlying,
    });

    throw new GdprErasureEffectFailedError(
      opts.stepIdx,
      opts.effectName,
      underlying,
      opts.attemptNumber
    );
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function extractAffectedRows(result: unknown): number {
  if (Array.isArray(result) && result.length >= 1) {
    const header = result[0] as { affectedRows?: number } | undefined;
    if (header && typeof header.affectedRows === 'number') return header.affectedRows;
  }
  if (result && typeof result === 'object' && 'affectedRows' in result) {
    const n = (result as { affectedRows: unknown }).affectedRows;
    if (typeof n === 'number') return n;
  }
  return 0;
}

function serializeOutcomeForAudit(outcome: PerStepOutcome): Record<string, unknown> {
  return {
    stepIdx: outcome.stepIdx,
    effectName: outcome.effectName,
    durationMs: outcome.durationMs,
    ok: outcome.ok,
    ...(outcome.rowsAffected !== undefined ? { rowsAffected: outcome.rowsAffected } : {}),
    ...(outcome.providerMessageId !== undefined
      ? { providerMessageId: outcome.providerMessageId }
      : {}),
    ...(outcome.skippedReason !== undefined ? { skippedReason: outcome.skippedReason } : {}),
  };
}
