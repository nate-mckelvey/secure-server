/**
 * apps/web/app/account/security/2fa/email-otp/disable/confirm/actions.ts
 *
 * S113 — confirm-phase Server Action for the disable-email-OTP email-confirm
 * flow. Closes carry-NEW-S112-email-otp-disable-surface. Clones the S99
 * TOTP disable-confirm shape with email-OTP second-factor verify swapped
 * in.
 *
 * Flow (two defense layers — NESTED stepped-up authentication):
 *   1. Per-IP rate-limit outer ring (anti-DDoS).
 *   2. Atomic redeem of the account_security_tokens row (kind='email_otp_
 *      disable') — proves the user clicked the email link.
 *   3. Read form `mode` discriminator: 'email_otp' | 'recovery_code'.
 *   4. Verify second factor:
 *      - email_otp path: consume a fresh email-OTP code via consumeEmailOtp-
 *        CodeByHash (the user requested + received it via the existing S112
 *        sendEmailOtpSignInCodeAction before submitting this form).
 *      - recovery_code path: hashRecoveryCode + atomic redeem via the SHARED
 *        redeemRecoveryCodeByHash (cross-flow consumption with /auth/2fa).
 *   5. On second-factor failure: write audit row
 *      `user.two_factor.email_otp.disable_second_factor_failed` + throw
 *      typed error. DO NOT proceed to the disable cascade.
 *   6. Disable cascade (atomic-ish; failures rollback nothing — admin force-
 *      disable is the escape hatch):
 *      - deleteAllEmailOtpCodesByUserId (clear pending + consumed rows)
 *      - deleteUnusedRecoveryCodesByUserId (drop unused recovery codes)
 *      - flip users.twoFactorEnabledAt = NULL
 *      - bump session_version_bumped_at = NOW()
 *   7. SAME-SESSION-PRESERVATION: renewSessionAuthTime() so the disabling
 *      device survives the session_version_bumped_at bump.
 *   8. Audit row `user.two_factor.email_otp.disable_confirmed` carries
 *      disableMethod.
 *
 * CROSS-MECHANISM-DISABLE-LOOP guarantee (S113 codification):
 *   The second-factor gate accepts email-OTP itself as a valid factor so a
 *   user with ONLY email-OTP enrolled can self-service disable. Mirrors the
 *   S99 codification for TOTP-only users (recovery codes are the fallback;
 *   here email-OTP IS the primary factor + recovery codes are the secondary).
 *
 * CROSS-FLOW recovery code consumption (S99 codification):
 *   Recovery codes redeemed here use the SAME atomic-redeem helper as
 *   /auth/2fa AND /account/security/2fa/disable/confirm. A code consumed at
 *   email-OTP disable-confirm marks itself used and cannot subsequently
 *   work at /auth/2fa (or vice versa).
 */

'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

import { currentVerifiedUserId } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import { checkPerIpRateLimit } from '@/lib/rate-limit/per-ip';
import { renewSessionAuthTime } from '@/lib/session-updates';
import {
  EMAIL_OTP_AUDIT_ACTIONS,
  adminScopedQuery,
  hashAccountSecurityToken,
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
  deleteAllEmailOtpCodesByUserId,
  deleteUnusedRecoveryCodesByUserId,
  eq,
  redeemAccountSecurityTokenByHash,
  redeemRecoveryCodeByHash,
  users,
} from '@client/db';

import {
  EmailOtpDisableConfirmTokenExpiredError,
  EmailOtpDisableConfirmTokenNotFoundError,
  EmailOtpDisableMissingConfirmTokenError,
  EmailOtpDisablePerIpRateLimitedError,
  EmailOtpDisableRecoveryCodeAlreadyUsedError,
  EmailOtpDisableRecoveryCodeNotFoundError,
  EmailOtpDisableSecondFactorMissingError,
  EmailOtpDisableSecondFactorVerifyFailedError,
  type EmailOtpDisableMethod,
  type SerializedDisableEmailOtpConfirmResult,
} from '../../_lib/action-types';
import { makeActionErrorMapper } from '@/lib/action-errors';

const REVALIDATE_PATH = '/account/security';

export async function confirmDisableEmailOtpAction(
  _prev: SerializedDisableEmailOtpConfirmResult | undefined,
  formData: FormData
): Promise<SerializedDisableEmailOtpConfirmResult> {
  try {
    const tokenRaw = formData.get('token');
    if (typeof tokenRaw !== 'string' || tokenRaw.trim().length === 0) {
      throw new EmailOtpDisableMissingConfirmTokenError();
    }
    const plaintext = tokenRaw.trim();
    const hash = hashAccountSecurityToken(plaintext);

    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const redeemedIp = truncateClientIp(xff);

    // Per-IP rate-limit outer ring (anti-DDoS).
    const ipRateOutcome = await checkPerIpRateLimit({
      surface: 'email_otp_disable_confirm',
      xForwardedFor: xff,
    });
    if (!ipRateOutcome.ok && ipRateOutcome.kind === 'limited') {
      Sentry.addBreadcrumb({
        category: 'rate_limit',
        level: 'warning',
        message: `per_ip_email_otp_disable_confirm.limited retryAfter=${ipRateOutcome.retryAfterSeconds}`,
        data: { truncatedIp: redeemedIp, retryAfterSeconds: ipRateOutcome.retryAfterSeconds },
      });
      throw new EmailOtpDisablePerIpRateLimitedError(ipRateOutcome.retryAfterSeconds);
    }

    const now = new Date();
    // Weakening 2FA from an emailed link also needs the owner's own fully
    // verified session: possession of the mailbox alone must not be enough.
    const sessionUserId = await currentVerifiedUserId();
    if (sessionUserId === null) throw new EmailOtpDisableConfirmTokenNotFoundError();

    const outcome = await redeemAccountSecurityTokenByHash({
      hash,
      redeemedAt: now,
      redeemedIp,
    });

    if (outcome.kind === 'not_found') throw new EmailOtpDisableConfirmTokenNotFoundError();
    if (outcome.kind === 'expired') {
      throw new EmailOtpDisableConfirmTokenExpiredError(outcome.token.expiresAt);
    }

    const token = outcome.token;
    if (token.kind !== 'email_otp_disable') {
      // Mismatched token kind — surface as not-found rather than leaking
      // that a DIFFERENT-kind token exists at this hash.
      throw new EmailOtpDisableConfirmTokenNotFoundError();
    }
    if (token.userId !== sessionUserId) throw new EmailOtpDisableConfirmTokenNotFoundError();

    if (outcome.kind === 'already_redeemed') {
      // Idempotent — the prior redeem already did the disable cascade.
      return { ok: true, kind: 'disable_already_confirmed' };
    }

    // Second-factor verify (NESTED stepped-up auth).
    const disableMethod = await verifySecondFactor({
      userId: token.userId,
      formData,
      truncatedIp: redeemedIp,
      now,
    });

    // Disable cascade.

    // 1. Drop ALL email-OTP rows (pending + consumed; idempotent on retry).
    const deleteEmailOtpOutcome = await deleteAllEmailOtpCodesByUserId(token.userId);
    if (!deleteEmailOtpOutcome.ok) {
      throw new Error(
        deleteEmailOtpOutcome.error instanceof Error
          ? deleteEmailOtpOutcome.error.message
          : 'delete email-OTP codes failed'
      );
    }

    // 2. Drop unused recovery codes.
    const deleteRecoveryOutcome = await deleteUnusedRecoveryCodesByUserId(token.userId);
    if (!deleteRecoveryOutcome.ok) {
      throw new Error(
        deleteRecoveryOutcome.error instanceof Error
          ? deleteRecoveryOutcome.error.message
          : 'delete recovery codes failed'
      );
    }

    // 3. Flip users.twoFactorEnabledAt + bump session_version_bumped_at
    //    (single UPDATE so both writes commit atomically).
    await adminScopedQuery('user.two_factor.email_otp.disable.update_users', async () =>
      db
        .update(users)
        .set({
          twoFactorEnabledAt: null,
          sessionVersionBumpedAt: now,
          updatedAt: now,
        })
        .where(eq(users.id, token.userId))
    );

    // 4. SAME-SESSION-PRESERVATION — refresh the current device's JWT.
    await maybeRefreshCurrentSession(token.userId);

    // 5. Audit + Sentry + logger.
    await auditLog({
      actionType: EMAIL_OTP_AUDIT_ACTIONS.disable_confirmed,
      targetType: 'user',
      targetId: token.userId,
      payload: {
        userId: token.userId,
        accountSecurityTokenId: token.id,
        redeemedIp,
        deletedEmailOtpRows: deleteEmailOtpOutcome.deletedRows,
        deletedRecoveryCodes: deleteRecoveryOutcome.deletedRows,
        disableMethod,
      },
      auditReason: `User ${token.userId} email-OTP disabled via email-confirm + ${disableMethod} (tokenId=${token.id})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.two_factor_email_otp',
      level: 'info',
      message: `user.two_factor.email_otp.disable_confirmed userId=${token.userId} tokenId=${token.id} method=${disableMethod}`,
    });

    logger.info('user.two_factor.email_otp.disable_confirmed', {
      user_id: token.userId,
      account_security_token_id: token.id,
      disable_method: disableMethod,
    });

    revalidatePath(REVALIDATE_PATH);
    return { ok: true, kind: 'disable_confirmed', disableMethod };
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor_email_otp.disable_confirm' },
    });
    return toError(err);
  }
}

// ---------------------------------------------------------------------------
// Second-factor verify — NESTED stepped-up auth
// ---------------------------------------------------------------------------

async function verifySecondFactor(opts: {
  userId: number;
  formData: FormData;
  truncatedIp: string | null;
  now: Date;
}): Promise<EmailOtpDisableMethod> {
  const rawMode = opts.formData.get('mode');
  const mode: EmailOtpDisableMethod = rawMode === 'recovery_code' ? 'recovery_code' : 'email_otp';

  if (mode === 'email_otp') {
    const codeRaw = opts.formData.get('code');
    if (typeof codeRaw !== 'string' || codeRaw.trim().length === 0) {
      throw new EmailOtpDisableSecondFactorMissingError();
    }
    const normalized = normalizeEmailOtpCode(codeRaw);
    if (!normalized) {
      await writeDisableSecondFactorFailedAudit({
        userId: opts.userId,
        method: 'email_otp',
        truncatedIp: opts.truncatedIp,
        reason: 'malformed_input',
      });
      throw new EmailOtpDisableSecondFactorVerifyFailedError();
    }
    const codeHash = hashEmailOtpCode(normalized);
    const consumeOutcome = await consumeEmailOtpCodeByHash({
      userId: opts.userId,
      codeHash,
      atTime: opts.now,
      consumedIp: opts.truncatedIp,
    });

    if (consumeOutcome.kind !== 'ok') {
      await writeDisableSecondFactorFailedAudit({
        userId: opts.userId,
        method: 'email_otp',
        truncatedIp: opts.truncatedIp,
        reason: consumeOutcome.kind,
      });
      throw new EmailOtpDisableSecondFactorVerifyFailedError();
    }

    return 'email_otp';
  }

  // mode === 'recovery_code'
  const codeRaw = opts.formData.get('recovery_code');
  if (typeof codeRaw !== 'string' || codeRaw.trim().length === 0) {
    throw new EmailOtpDisableSecondFactorMissingError();
  }
  const normalized = normalizeRecoveryCode(codeRaw);
  if (!normalized) {
    await writeDisableSecondFactorFailedAudit({
      userId: opts.userId,
      method: 'recovery_code',
      truncatedIp: opts.truncatedIp,
      reason: 'malformed_input',
    });
    throw new EmailOtpDisableRecoveryCodeNotFoundError();
  }

  const codeHash = hashRecoveryCode(normalized);
  const redeemOutcome = await redeemRecoveryCodeByHash({
    codeHash,
    usedAt: opts.now,
    usedIp: opts.truncatedIp,
  });

  if (redeemOutcome.kind === 'not_found') {
    await writeDisableSecondFactorFailedAudit({
      userId: opts.userId,
      method: 'recovery_code',
      truncatedIp: opts.truncatedIp,
      reason: 'not_found',
    });
    throw new EmailOtpDisableRecoveryCodeNotFoundError();
  }

  if (redeemOutcome.kind === 'already_used') {
    await writeDisableSecondFactorFailedAudit({
      userId: opts.userId,
      method: 'recovery_code',
      truncatedIp: opts.truncatedIp,
      reason: 'already_used',
      codeId: redeemOutcome.code.id,
    });
    throw new EmailOtpDisableRecoveryCodeAlreadyUsedError(redeemOutcome.previousUsedAt);
  }

  // Defensive cross-user check (S98 codification).
  if (redeemOutcome.code.userId !== opts.userId) {
    Sentry.captureMessage(
      `user.two_factor.email_otp.disable_recovery_code_cross_user_collision userId=${opts.userId} codeUserId=${redeemOutcome.code.userId}`,
      'error'
    );
    throw new EmailOtpDisableRecoveryCodeNotFoundError();
  }

  return 'recovery_code';
}

async function writeDisableSecondFactorFailedAudit(opts: {
  userId: number;
  method: EmailOtpDisableMethod;
  truncatedIp: string | null;
  reason: string;
  codeId?: number;
}): Promise<void> {
  await auditLog({
    actionType: EMAIL_OTP_AUDIT_ACTIONS.disable_second_factor_failed,
    actorUserId: opts.userId,
    targetType: 'user',
    targetId: opts.userId,
    payload: {
      userId: opts.userId,
      method: opts.method,
      truncatedIp: opts.truncatedIp,
      reason: opts.reason,
      ...(opts.codeId !== undefined ? { codeId: opts.codeId } : {}),
    },
    auditReason: `User ${opts.userId} email-OTP disable-confirm second-factor FAILED (method=${opts.method}; reason=${opts.reason})`,
  });
  Sentry.addBreadcrumb({
    category: 'user.two_factor_email_otp',
    level: 'warning',
    message: `user.two_factor.email_otp.disable_second_factor_failed userId=${opts.userId} method=${opts.method} reason=${opts.reason}`,
    data: { userId: opts.userId, method: opts.method, reason: opts.reason },
  });
}

async function maybeRefreshCurrentSession(subjectUserId: number): Promise<void> {
  try {
    await renewSessionAuthTime(subjectUserId);
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor_email_otp.disable.session_refresh_failed' },
      extra: { subjectUserId },
    });
  }
}

const toError = makeActionErrorMapper(
  [
    EmailOtpDisableMissingConfirmTokenError,
    EmailOtpDisableConfirmTokenNotFoundError,
    EmailOtpDisableConfirmTokenExpiredError,
    EmailOtpDisablePerIpRateLimitedError,
    EmailOtpDisableSecondFactorMissingError,
    EmailOtpDisableSecondFactorVerifyFailedError,
    EmailOtpDisableRecoveryCodeNotFoundError,
    EmailOtpDisableRecoveryCodeAlreadyUsedError,
  ],
  {
    name: 'EmailOtpDisableConfirmUnknownError',
    message: 'Could not complete the disable-email-OTP action. Please try the link again.',
  }
);
