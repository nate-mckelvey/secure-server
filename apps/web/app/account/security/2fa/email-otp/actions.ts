/**
 * apps/web/app/account/security/2fa/email-otp/actions.ts
 *
 * Path-AP-email-OTP-2fa-enrollment-class-N5-closure / S112 — Enrollment
 * Server Actions for the email-OTP 2FA surface at /account/security/2fa/
 * email-otp/. FIFTH member of the S98 2FA enrollment class (TOTP S98 +
 * WebAuthn S102 + Trusted-device S103 + Push S105 + Email-OTP S112) —
 * closes the rule-of-five for the 2FA enrollment class.
 *
 * Two enrollment actions:
 *   1. `enrollEmailOtpAction` — mints a fresh 6-digit code, hashes it,
 *      INSERTs the pending row, sends the email. Returns metadata
 *      (sentToEmail + expiresAt) for the client to render the "check
 *      your email" view. NO DB write of the user's two_factor_enabled_at
 *      flag yet (deferred to verify so an attacker who steals an enroll
 *      link can't half-enable 2FA on the user's account).
 *   2. `verifyEmailOtpEnrollmentAction` — atomic consume of the matching
 *      pending code row + flip users.two_factor_enabled_at + INSERT the
 *      10 recovery codes batch + audit row + Sentry breadcrumb. On
 *      success returns the 10 recovery codes plaintext for the show-once
 *      modal (mirrors TOTP enroll-verify shape).
 *
 * Plaintext leak surface (S95 + S98 + S112 codification):
 *   - The 6-digit OTP plaintext flows through enrollEmailOtpAction's
 *     internal call frame, into the Resend email body + user's inbox,
 *     then dropped. NEVER persisted in DB / audit_log / Sentry / logger.
 *   - The verify path receives the plaintext from the user's submission,
 *     normalizes + hashes it for lookup, then drops the plaintext.
 *   - The recovery codes plaintext flows through verifyEmailOtpEnrollment-
 *     Action's return value into the plaintext-show-once modal, then
 *     dropped. NEVER persisted (only hashes touch the DB).
 *   - Dedicated integration test asserts plaintext NOT in audit_log
 *     payload JSON serialization.
 *
 * Four defense layers per S97 USER-FACING SECURITY-ACTION SURFACE CLASS:
 *   requireSignedInUser + Turnstile + per-userId rate-limit + audit_log.
 *   (NO email-confirm-link layer — email-OTP IS the email-confirm-equivalent
 *   for this surface; adding a confirm link on top would be redundant.)
 *
 * SAME-SESSION-PRESERVATION (S97 codification):
 *   Enrollment does NOT bump session_version_bumped_at. The user is
 *   currently signed in and enrolling 2FA for future sign-ins; their
 *   current cookie is unaffected. Mirrors the TOTP enroll behavior.
 */

'use server';

import { headers } from 'next/headers';
import { randomUUID } from 'node:crypto';
import * as Sentry from '@sentry/nextjs';

import { auditLog } from '@/lib/audit-log';
import { requireSignedInUser } from '@/lib/auth-helpers';
import {
  checkEmailOtpEnrollSendRateLimit,
  checkEmailOtpEnrollVerifyRateLimit,
} from '@/lib/rate-limit/email-otp-rate-limit';
import {
  EMAIL_OTP_AUDIT_ACTIONS,
  TWO_FACTOR_AUDIT_ACTIONS,
  computeEmailOtpExpiresAt,
  generateEmailOtpCode,
  generateRecoveryCodes,
  hashEmailOtpCode,
  hashRecoveryCode,
  logger,
  normalizeEmailOtpCode,
  normalizeRecoveryCode,
  truncateClientIp,
} from '@client/shared';
import {
  consumeEmailOtpCodeByHash,
  db,
  eq,
  insertEmailOtpCode,
  insertRecoveryCodeBatch,
  users,
} from '@client/db';

import {
  EmailOtpAlreadyConsumedError,
  EmailOtpAlreadyEnrolledError,
  EmailOtpExpiredCodeError,
  EmailOtpInvalidCodeError,
  EmailOtpInvalidPayloadError,
  EmailOtpPersistFailedError,
  EmailOtpRateLimitedError,
  EmailOtpSendFailedError,
  EmailOtpTurnstileMissingTokenError,
  EmailOtpTurnstileVerificationFailedError,
  type SerializedEnrollEmailOtpResult,
  type SerializedVerifyEmailOtpEnrollmentResult,
} from './_lib/action-types';
import { sendEmailOtpCode } from './_lib/send-email-otp-code';
import { makeActionErrorMapper } from '@/lib/action-errors';

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const ENROLL_TURNSTILE_ACTION = 'email_otp_enroll';
const VERIFY_TURNSTILE_ACTION = 'email_otp_enroll_verify';

// ---------------------------------------------------------------------------
// enrollEmailOtpAction — mint code + INSERT pending row + send email.
// ---------------------------------------------------------------------------

export async function enrollEmailOtpAction(
  _prev: SerializedEnrollEmailOtpResult | undefined,
  formData: FormData
): Promise<SerializedEnrollEmailOtpResult> {
  try {
    const user = await requireSignedInUser('/account/security/2fa/email-otp/enroll');

    const turnstileToken = formData.get('cf-turnstile-response');
    if (typeof turnstileToken !== 'string' || turnstileToken.trim().length === 0) {
      throw new EmailOtpTurnstileMissingTokenError();
    }
    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const remoteIp = xff?.split(',')[0]?.trim();
    await verifyTurnstileOrThrow({
      token: turnstileToken,
      remoteIp,
      expectedAction: ENROLL_TURNSTILE_ACTION,
    });

    const rateOutcome = await checkEmailOtpEnrollSendRateLimit({ userId: user.id });
    if (!rateOutcome.ok && rateOutcome.kind === 'limited') {
      throw new EmailOtpRateLimitedError(rateOutcome.retryAfterSeconds);
    }

    // Defense — re-check enrollment state immediately before INSERT so a
    // user who already has TOTP/WebAuthn/Push/Trusted-device set is not
    // shown a separate email-OTP enroll path. The /account/security loader
    // also gates this UX, but defense-in-depth at the action layer.
    const userRows = await db
      .select({ twoFactorEnabledAt: users.twoFactorEnabledAt })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);
    if (userRows[0]?.twoFactorEnabledAt !== null && userRows[0]?.twoFactorEnabledAt !== undefined) {
      throw new EmailOtpAlreadyEnrolledError();
    }

    const now = new Date();
    const plaintext = generateEmailOtpCode();
    const codeHash = hashEmailOtpCode(plaintext);
    const expiresAt = computeEmailOtpExpiresAt(now);
    const generationBatchId = randomUUID();

    const insertOutcome = await insertEmailOtpCode({
      userId: user.id,
      codeHash,
      sentToEmail: user.email,
      expiresAt,
      generationBatchId,
      issuedAt: now,
    });
    if (!insertOutcome.ok) {
      throw new EmailOtpPersistFailedError(
        insertOutcome.error instanceof Error ? insertOutcome.error.message : undefined
      );
    }

    try {
      await sendEmailOtpCode({
        userId: user.id,
        to: user.email,
        toName: user.name,
        code: plaintext,
        expiresAt,
        purpose: 'enrollment',
        generationBatchId,
      });
    } catch (err) {
      throw new EmailOtpSendFailedError(err instanceof Error ? err.message : undefined);
    }

    const truncatedIp = truncateClientIp(xff);
    await auditLog({
      actionType: EMAIL_OTP_AUDIT_ACTIONS.enroll_code_sent,
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      payload: {
        userId: user.id,
        secretId: insertOutcome.id,
        sentToEmail: user.email,
        generationBatchId,
        truncatedIp,
        expiresAt: expiresAt.toISOString(),
      },
      auditReason: `User ${user.email} requested email-OTP enrollment code (secretId=${insertOutcome.id})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.two_factor_email_otp',
      level: 'info',
      message: `user.two_factor.email_otp.enroll_code_sent userId=${user.id}`,
      data: { userId: user.id, secretId: insertOutcome.id, generationBatchId },
    });

    logger.info('user.two_factor.email_otp.enroll_code_sent', {
      user_id: user.id,
      secret_id: insertOutcome.id,
      generation_batch_id: generationBatchId,
    });

    return {
      ok: true,
      kind: 'email_otp_sent',
      sentToEmail: user.email,
      expiresAt: expiresAt.toISOString(),
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor_email_otp.enroll' } });
    return toEnrollError(err);
  }
}

// ---------------------------------------------------------------------------
// verifyEmailOtpEnrollmentAction — consume code + flip flag + INSERT
// recovery codes + audit.
// ---------------------------------------------------------------------------

export async function verifyEmailOtpEnrollmentAction(
  _prev: SerializedVerifyEmailOtpEnrollmentResult | undefined,
  formData: FormData
): Promise<SerializedVerifyEmailOtpEnrollmentResult> {
  try {
    const user = await requireSignedInUser('/account/security/2fa/email-otp/enroll');

    const turnstileToken = formData.get('cf-turnstile-response');
    if (typeof turnstileToken !== 'string' || turnstileToken.trim().length === 0) {
      throw new EmailOtpTurnstileMissingTokenError();
    }
    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const remoteIp = xff?.split(',')[0]?.trim();
    await verifyTurnstileOrThrow({
      token: turnstileToken,
      remoteIp,
      expectedAction: VERIFY_TURNSTILE_ACTION,
    });

    const rateOutcome = await checkEmailOtpEnrollVerifyRateLimit({ userId: user.id });
    if (!rateOutcome.ok && rateOutcome.kind === 'limited') {
      throw new EmailOtpRateLimitedError(rateOutcome.retryAfterSeconds);
    }

    const codeRaw = formData.get('code');
    if (typeof codeRaw !== 'string') {
      throw new EmailOtpInvalidPayloadError('code missing');
    }
    const normalized = normalizeEmailOtpCode(codeRaw);
    if (!normalized) {
      throw new EmailOtpInvalidCodeError();
    }
    const codeHash = hashEmailOtpCode(normalized);
    const truncatedIp = truncateClientIp(xff);

    const now = new Date();
    const consumeOutcome = await consumeEmailOtpCodeByHash({
      userId: user.id,
      codeHash,
      atTime: now,
      consumedIp: truncatedIp,
    });

    if (consumeOutcome.kind === 'not_found') {
      await auditLog({
        actionType: EMAIL_OTP_AUDIT_ACTIONS.enrollment_verify_failed,
        actorUserId: user.id,
        targetType: 'user',
        targetId: user.id,
        payload: {
          userId: user.id,
          reason: 'not_found',
          truncatedIp,
        },
        auditReason: `User ${user.id} email-OTP enrollment verify FAILED (reason=not_found)`,
      });
      throw new EmailOtpInvalidCodeError();
    }

    if (consumeOutcome.kind === 'expired') {
      await auditLog({
        actionType: EMAIL_OTP_AUDIT_ACTIONS.enrollment_verify_failed,
        actorUserId: user.id,
        targetType: 'user',
        targetId: user.id,
        payload: {
          userId: user.id,
          secretId: consumeOutcome.code.id,
          reason: 'expired',
          expiresAt: consumeOutcome.expiresAt.toISOString(),
          truncatedIp,
        },
        auditReason: `User ${user.id} email-OTP enrollment verify FAILED (reason=expired; secretId=${consumeOutcome.code.id})`,
      });
      throw new EmailOtpExpiredCodeError();
    }

    if (consumeOutcome.kind === 'already_consumed') {
      await auditLog({
        actionType: EMAIL_OTP_AUDIT_ACTIONS.enrollment_verify_failed,
        actorUserId: user.id,
        targetType: 'user',
        targetId: user.id,
        payload: {
          userId: user.id,
          secretId: consumeOutcome.code.id,
          reason: 'already_consumed',
          previousConsumedAt: consumeOutcome.previousConsumedAt.toISOString(),
          truncatedIp,
        },
        auditReason: `User ${user.id} email-OTP enrollment verify FAILED (reason=already_consumed; secretId=${consumeOutcome.code.id})`,
      });
      throw new EmailOtpAlreadyConsumedError();
    }

    // Success path — consumeOutcome.kind === 'ok'.

    // Flip the user's two_factor_enabled_at marker so the next OAuth
    // sign-in stamps the requires2faVerification flag on the JWT.
    try {
      await db
        .update(users)
        .set({ twoFactorEnabledAt: now, updatedAt: now })
        .where(eq(users.id, user.id));
    } catch (err) {
      throw new EmailOtpPersistFailedError(
        err instanceof Error ? err.message : 'flip enabled flag failed'
      );
    }

    // Generate 10 recovery codes plaintext, hash each, INSERT the batch.
    const recoveryCodes = generateRecoveryCodes();
    const recoveryBatchId = randomUUID();
    const batchEntries = recoveryCodes.map((displayed) => {
      const normalizedCode = normalizeRecoveryCode(displayed);
      if (!normalizedCode) {
        throw new EmailOtpPersistFailedError(
          'recovery-code generator produced non-normalizable code'
        );
      }
      return { codeHash: hashRecoveryCode(normalizedCode) };
    });

    const insertCodesOutcome = await insertRecoveryCodeBatch({
      userId: user.id,
      generationBatchId: recoveryBatchId,
      issuedAt: now,
      entries: batchEntries,
    });
    if (!insertCodesOutcome.ok) {
      throw new EmailOtpPersistFailedError(
        insertCodesOutcome.error instanceof Error ? insertCodesOutcome.error.message : undefined
      );
    }

    // Audit row — defense-in-depth payload INCLUDES userId + userEmail +
    // secretId + recoveryCodesCount + recoveryBatchId + truncatedIp.
    // EXCLUDES the plaintext OTP code + plaintext recovery codes. The
    // dedicated plaintext-leak test asserts the payload JSON does NOT
    // contain the plaintext substrings.
    await auditLog({
      actionType: EMAIL_OTP_AUDIT_ACTIONS.enrollment_verified,
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      payload: {
        userId: user.id,
        userEmail: user.email,
        secretId: consumeOutcome.code.id,
        recoveryCodesCount: recoveryCodes.length,
        recoveryCodesBatchId: recoveryBatchId,
        enrolledAt: now.toISOString(),
        truncatedIp,
      },
      auditReason: `User ${user.email} enrolled email-OTP 2FA (secretId=${consumeOutcome.code.id}; recoveryBatchId=${recoveryBatchId})`,
    });

    // Mirror the canonical TWO_FACTOR_AUDIT_ACTIONS.enrolled row so admin
    // surfaces that filter on `user.two_factor.enrolled` pick up email-OTP
    // enrollments alongside TOTP / WebAuthn / Push enrollments.
    await auditLog({
      actionType: TWO_FACTOR_AUDIT_ACTIONS.enrolled,
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      payload: {
        userId: user.id,
        userEmail: user.email,
        method: 'email_otp',
        secretId: consumeOutcome.code.id,
        recoveryCodesCount: recoveryCodes.length,
        recoveryCodesBatchId: recoveryBatchId,
        enrolledAt: now.toISOString(),
        truncatedIp,
      },
      auditReason: `User ${user.email} enrolled 2FA (method=email_otp; secretId=${consumeOutcome.code.id})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.two_factor_email_otp',
      level: 'info',
      message: `user.two_factor.email_otp.enrollment_verified userId=${user.id}`,
      data: {
        userId: user.id,
        secretId: consumeOutcome.code.id,
        recoveryCodesBatchId: recoveryBatchId,
      },
    });

    logger.info('user.two_factor.email_otp.enrollment_verified', {
      user_id: user.id,
      secret_id: consumeOutcome.code.id,
      recovery_codes_batch_id: recoveryBatchId,
    });

    return {
      ok: true,
      kind: 'enrollment_verified',
      recoveryCodes,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor_email_otp.enroll.verify' } });
    return toVerifyError(err);
  }
}

// ---------------------------------------------------------------------------
// Turnstile verify helper — inlined to keep this file self-contained.
// Future consolidation (after N=5 consumers settles) will lift into a
// shared @/lib helper.
// ---------------------------------------------------------------------------

async function verifyTurnstileOrThrow(opts: {
  token: string;
  remoteIp: string | undefined;
  expectedAction: string;
}): Promise<void> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    throw new EmailOtpTurnstileVerificationFailedError(['secret-not-configured']);
  }
  const params = new URLSearchParams();
  params.set('secret', secret);
  params.set('response', opts.token);
  if (opts.remoteIp) params.set('remoteip', opts.remoteIp);

  let body: { success: boolean; ['error-codes']?: string[]; action?: string };
  try {
    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    body = await res.json();
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'email_otp_turnstile_verify_fetch' } });
    throw new EmailOtpTurnstileVerificationFailedError(['verify-fetch-failed']);
  }

  if (!body.success) {
    throw new EmailOtpTurnstileVerificationFailedError(body['error-codes'] ?? []);
  }
  if (body.action && body.action !== opts.expectedAction) {
    throw new EmailOtpTurnstileVerificationFailedError(['action-mismatch']);
  }
}

const toEnrollError = makeActionErrorMapper(
  [
    EmailOtpTurnstileMissingTokenError,
    EmailOtpTurnstileVerificationFailedError,
    EmailOtpAlreadyEnrolledError,
    EmailOtpRateLimitedError,
    EmailOtpPersistFailedError,
    EmailOtpSendFailedError,
  ],
  {
    name: 'EmailOtpEnrollUnknownError',
    message:
      'Could not start email-OTP enrollment. Please try again, or contact support@example.com if the issue persists.',
  }
);

const toVerifyError = makeActionErrorMapper(
  [
    EmailOtpTurnstileMissingTokenError,
    EmailOtpTurnstileVerificationFailedError,
    EmailOtpRateLimitedError,
    EmailOtpInvalidPayloadError,
    EmailOtpInvalidCodeError,
    EmailOtpExpiredCodeError,
    EmailOtpAlreadyConsumedError,
    EmailOtpPersistFailedError,
  ],
  {
    name: 'EmailOtpEnrollVerifyUnknownError',
    message:
      'Could not complete email-OTP enrollment. Please try again, or contact support@example.com if the issue persists.',
  }
);
