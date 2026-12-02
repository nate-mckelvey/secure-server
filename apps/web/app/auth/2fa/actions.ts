/**
 * apps/web/app/auth/2fa/actions.ts
 *
 * P15-65f-user-facing-2fa / S98 — Sign-in verify Server Action for the
 * stepped-up authentication flow. Handles BOTH TOTP code path AND
 * recovery code path via a `mode` discriminator on the form data.
 *
 * Path entry:
 *   Middleware redirects signed-in users with token.requires2faVerification=true
 *   to /auth/2fa?callbackUrl=<original>. The page renders the
 *   TwoFactorVerifyForm. On submit this action:
 *     1. Loads the active user_2fa_secret OR (recovery mode) the
 *        matching recovery code row.
 *     2. (TOTP mode) Decrypts the secret + verifies the code with ±1 step
 *        tolerance.
 *        (recovery mode) Hashes the normalized code + atomic-redeems
 *        via the user-2fa-recovery-codes helper.
 *     3. On success: calls unstable_update({ requires2faVerification: false })
 *        to re-mint the JWT with the flag cleared, then audit row +
 *        Sentry breadcrumb. The middleware's next protected-route check
 *        sees the cleared flag + lets the user proceed.
 *
 * Plaintext leak surface (S95 + S98 codification):
 *   - TOTP code: never persisted. Logged via Sentry breadcrumb at WARN
 *     level on verify failure (without the code value).
 *   - Recovery code plaintext: hashed at perimeter + dropped. The
 *     audit row records codeId + remainingUnusedCount + truncatedIp.
 *
 * Rate-limit:
 *   Distinct Redis key from enrollment verify per Q5 sign-off. 5/hour
 *   per userId. Fail-open on Redis-dormant (S97 codification).
 *
 * Recovery-code exhaustion email (Q4 sign-off):
 *   When the redeem leaves the user with 0 unused codes, fire a
 *   notification email via send-recovery-codes-exhausted-email.ts. The
 *   email send happens AFTER the JWT refresh + audit row (so it's
 *   non-blocking on the user's sign-in success).
 */

'use server';

import { cookies, headers } from 'next/headers';
import { randomUUID } from 'node:crypto';
import * as Sentry from '@sentry/nextjs';

import { clearTwoFactorGate } from '@/lib/session-updates';
import { pendingSignInUserId } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import { checkPerIpRateLimit } from '@/lib/rate-limit/per-ip';
import {
  checkEmailOtpSignInSendRateLimit,
  checkEmailOtpSignInVerifyRateLimit,
} from '@/lib/rate-limit/email-otp-rate-limit';
import { checkTotpSignInVerifyRateLimit } from '@/lib/rate-limit/totp-rate-limit';
import {
  getTotpEncryptionKeyOrThrow,
  getTotpEncryptionKeySecondaryOrNull,
} from '@/lib/totp-encryption-key';
import { mintTrustedDeviceForUser } from '@/lib/trusted-device-mint';
import { sendRecoveryCodesExhaustedEmail } from './_lib/send-recovery-codes-exhausted-email';
import { sendEmailOtpCode } from '../../account/security/2fa/email-otp/_lib/send-email-otp-code';
import {
  EMAIL_OTP_AUDIT_ACTIONS,
  TRUSTED_DEVICE_COOKIE_NAME,
  TRUSTED_DEVICE_COOKIE_SAME_SITE,
  TWO_FACTOR_AUDIT_ACTIONS,
  base32Decode,
  computeEmailOtpExpiresAt,
  decryptWithFallback,
  generateEmailOtpCode,
  hashEmailOtpCode,
  hashRecoveryCode,
  logger,
  normalizeEmailOtpCode,
  normalizeRecoveryCode,
  truncateClientIp,
  verifyTotpCode,
  type TrustedDeviceMintFactor,
} from '@client/shared';
import {
  consumeEmailOtpCodeByHash,
  countUnusedRecoveryCodesByUserId,
  insertEmailOtpCode,
  loadActiveUser2faSecretByUserId,
  redeemRecoveryCodeByHash,
  touchUser2faSecretLastUsedAt,
  db,
  eq,
  users,
} from '@client/db';

import {
  EmailOtpAlreadyConsumedError,
  EmailOtpExpiredCodeError,
  EmailOtpInvalidCodeError,
  EmailOtpInvalidPayloadError,
  EmailOtpPersistFailedError,
  EmailOtpRateLimitedError,
  EmailOtpSendFailedError,
  EmailOtpSignInNotEnrolledError,
  type SerializedSendEmailOtpSignInCodeResult,
} from '../../account/security/2fa/email-otp/_lib/action-types';
import {
  TwoFactorDecryptionFailedError,
  TwoFactorMisconfiguredError,
  TwoFactorRateLimitedError,
  TwoFactorRecoveryCodeAlreadyUsedError,
  TwoFactorRecoveryCodeNotFoundError,
  TwoFactorSignInNotEnrolledError,
  TwoFactorSignInPerIpRateLimitedError,
  TwoFactorSignInVerifyFailedError,
  type SerializedVerifyTwoFactorAtSignInResult,
} from '../../account/security/2fa/_lib/action-types';
import { makeActionErrorMapper } from '@/lib/action-errors';

export async function verifyTwoFactorAtSignInAction(
  _prev: SerializedVerifyTwoFactorAtSignInResult | undefined,
  formData: FormData
): Promise<SerializedVerifyTwoFactorAtSignInResult> {
  try {
    const userId = await pendingSignInUserId();
    if (userId === null) {
      // No usable session — middleware should have redirected to
      // /auth/signin, but fail closed here so the action doesn't crash.
      throw new TwoFactorSignInNotEnrolledError();
    }

    const mode = formData.get('mode');
    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const userAgent = headerList.get('user-agent');
    const truncatedIp = truncateClientIp(xff);
    const now = new Date();
    const trustDeviceOptIn = formData.get('trust_device') === '1';

    // S99 — per-IP rate-limit OUTER RING (carry-89 closes). Fail-open on
    // Redis-dormant per S97 codification. Runs BEFORE the per-userId
    // check so a distributed attacker rotating session cookies hits the
    // IP-level throttle first.
    const ipRateOutcome = await checkPerIpRateLimit({
      surface: 'totp_signin_verify',
      xForwardedFor: xff,
    });
    if (!ipRateOutcome.ok && ipRateOutcome.kind === 'limited') {
      Sentry.addBreadcrumb({
        category: 'rate_limit',
        level: 'warning',
        message: `per_ip_totp_signin_verify.limited retryAfter=${ipRateOutcome.retryAfterSeconds}`,
        data: { truncatedIp, retryAfterSeconds: ipRateOutcome.retryAfterSeconds },
      });
      throw new TwoFactorSignInPerIpRateLimitedError(ipRateOutcome.retryAfterSeconds);
    }

    // Email-OTP branch — uses its OWN per-userId rate-limit (S104 isolated
    // delegate) so its budget is independent of the TOTP/recovery_code
    // shared bucket. Dispatched BEFORE the TOTP rate-limit so email_otp
    // attempts don't poison the TOTP brute-force budget and vice versa.
    if (mode === 'email_otp') {
      return await verifyEmailOtp({
        userId,
        formData,
        truncatedIp,
        userAgent,
        xForwardedFor: xff,
        trustDeviceOptIn,
        now,
      });
    }

    // Rate-limit BEFORE any TOTP / recovery-code verify work to make brute-
    // force pointless. Shared bucket across the two mechanisms (recovery
    // codes are the TOTP fallback per S98 codification).
    const rateOutcome = await checkTotpSignInVerifyRateLimit({ userId });
    if (!rateOutcome.ok && rateOutcome.kind === 'limited') {
      throw new TwoFactorRateLimitedError(rateOutcome.retryAfterSeconds);
    }

    if (mode === 'recovery_code') {
      return await verifyRecoveryCode({
        userId,
        formData,
        truncatedIp,
        userAgent,
        xForwardedFor: xff,
        trustDeviceOptIn,
        now,
      });
    }

    return await verifyTotp({
      userId,
      formData,
      truncatedIp,
      userAgent,
      xForwardedFor: xff,
      trustDeviceOptIn,
      now,
    });
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor.verify_signin' } });
    return toError(err);
  }
}

// ---------------------------------------------------------------------------
// TOTP branch
// ---------------------------------------------------------------------------

async function verifyTotp(opts: {
  userId: number;
  formData: FormData;
  truncatedIp: string | null;
  userAgent: string | null;
  xForwardedFor: string | null;
  trustDeviceOptIn: boolean;
  now: Date;
}): Promise<SerializedVerifyTwoFactorAtSignInResult> {
  const code = opts.formData.get('code');
  if (typeof code !== 'string') {
    throw new TwoFactorSignInVerifyFailedError();
  }

  const secretOutcome = await loadActiveUser2faSecretByUserId(opts.userId);
  if (secretOutcome.status !== 'active') {
    throw new TwoFactorSignInNotEnrolledError();
  }

  const primaryKey = getTotpEncryptionKeyOrThrow();
  const secondaryKey = getTotpEncryptionKeySecondaryOrNull();
  let base32Secret: string;
  try {
    base32Secret = decryptWithFallback({
      encryptedBlob: secretOutcome.secret.encryptedSecret,
      primaryKey,
      secondaryKey,
    }).plaintext;
  } catch (err) {
    throw new TwoFactorDecryptionFailedError(err instanceof Error ? err.message : 'decrypt failed');
  }

  let secretBytes: Buffer;
  try {
    secretBytes = base32Decode(base32Secret);
  } catch (err) {
    throw new TwoFactorDecryptionFailedError(
      `base32 decode failed: ${err instanceof Error ? err.message : 'unknown'}`
    );
  }

  const verifyResult = verifyTotpCode({
    secret: secretBytes,
    code,
    unixSeconds: Math.floor(opts.now.getTime() / 1000),
  });

  if (!verifyResult.valid) {
    // Audit the failure so admins can see brute-force attempts in
    // the audit_log. EXCLUDES the attempted code value (S95
    // codification — never persist plaintext).
    await auditLog({
      actionType: TWO_FACTOR_AUDIT_ACTIONS.verify_failed,
      actorUserId: opts.userId,
      targetType: 'user',
      targetId: opts.userId,
      payload: {
        userId: opts.userId,
        method: 'totp',
        truncatedIp: opts.truncatedIp,
      },
      auditReason: `User ${opts.userId} 2FA verify FAILED (method=totp)`,
    });
    Sentry.addBreadcrumb({
      category: 'user.two_factor',
      level: 'warning',
      message: `user.two_factor.verify_failed userId=${opts.userId} method=totp`,
      data: { userId: opts.userId },
    });
    throw new TwoFactorSignInVerifyFailedError();
  }

  // Success — touch last_used_at + update users column + clear flag +
  // audit + Sentry.
  await touchUser2faSecretLastUsedAt({ userId: opts.userId, usedAt: opts.now }).catch((err) => {
    // Non-fatal — informational column only.
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor.touch_last_used_at_failed' },
      extra: { userId: opts.userId },
    });
  });

  try {
    await db
      .update(users)
      .set({ lastTwoFactorUsedAt: opts.now, updatedAt: opts.now })
      .where(eq(users.id, opts.userId));
  } catch (err) {
    // Non-fatal — same column already on the secret row.
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor.touch_user_last_used_at_failed' },
      extra: { userId: opts.userId },
    });
  }

  // Clear the requires2faVerification flag in the JWT via
  // unstable_update. The jwt callback in auth.ts copies the payload's
  // `requires2faVerification` field onto the token on trigger='update'.
  try {
    await clearTwoFactorGate();
  } catch (err) {
    // If the JWT refresh fails the user falls through to /auth/signin
    // on next nav. Non-fatal at the action layer.
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor.unstable_update_failed' },
      extra: { userId: opts.userId },
    });
  }

  await auditLog({
    actionType: TWO_FACTOR_AUDIT_ACTIONS.verified,
    actorUserId: opts.userId,
    targetType: 'user',
    targetId: opts.userId,
    payload: {
      userId: opts.userId,
      method: 'totp',
      truncatedIp: opts.truncatedIp,
      matchedWindow: verifyResult.matchedWindow,
    },
    auditReason: `User ${opts.userId} 2FA verify OK (method=totp; window=${verifyResult.matchedWindow})`,
  });

  Sentry.addBreadcrumb({
    category: 'user.two_factor',
    level: 'info',
    message: `user.two_factor.verified userId=${opts.userId} method=totp`,
    data: { userId: opts.userId, method: 'totp' },
  });

  logger.info('user.two_factor.verified', {
    user_id: opts.userId,
    method: 'totp',
  });

  // S103 — mint trusted-device cookie + DB row when the user opted in.
  if (opts.trustDeviceOptIn) {
    await tryMintTrustedDevice({
      userId: opts.userId,
      factor: 'totp',
      userAgent: opts.userAgent,
      xForwardedFor: opts.xForwardedFor,
      trustedAt: opts.now,
    });
  }

  return { ok: true, kind: 'totp_verified' };
}

// ---------------------------------------------------------------------------
// Recovery code branch
// ---------------------------------------------------------------------------

async function verifyRecoveryCode(opts: {
  userId: number;
  formData: FormData;
  truncatedIp: string | null;
  userAgent: string | null;
  xForwardedFor: string | null;
  trustDeviceOptIn: boolean;
  now: Date;
}): Promise<SerializedVerifyTwoFactorAtSignInResult> {
  const codeRaw = opts.formData.get('recovery_code');
  if (typeof codeRaw !== 'string') {
    throw new TwoFactorRecoveryCodeNotFoundError();
  }
  const normalized = normalizeRecoveryCode(codeRaw);
  if (!normalized) {
    // Audit malformed-input as a verify_failed (without the input).
    await auditLog({
      actionType: TWO_FACTOR_AUDIT_ACTIONS.verify_failed,
      actorUserId: opts.userId,
      targetType: 'user',
      targetId: opts.userId,
      payload: {
        userId: opts.userId,
        method: 'recovery_code',
        truncatedIp: opts.truncatedIp,
        reason: 'malformed_input',
      },
      auditReason: `User ${opts.userId} 2FA verify FAILED (method=recovery_code; reason=malformed)`,
    });
    throw new TwoFactorRecoveryCodeNotFoundError();
  }

  const codeHash = hashRecoveryCode(normalized);
  const redeemOutcome = await redeemRecoveryCodeByHash({
    codeHash,
    usedAt: opts.now,
    usedIp: opts.truncatedIp,
  });

  if (redeemOutcome.kind === 'not_found') {
    await auditLog({
      actionType: TWO_FACTOR_AUDIT_ACTIONS.verify_failed,
      actorUserId: opts.userId,
      targetType: 'user',
      targetId: opts.userId,
      payload: {
        userId: opts.userId,
        method: 'recovery_code',
        truncatedIp: opts.truncatedIp,
        reason: 'not_found',
      },
      auditReason: `User ${opts.userId} 2FA verify FAILED (method=recovery_code; reason=not_found)`,
    });
    throw new TwoFactorRecoveryCodeNotFoundError();
  }

  if (redeemOutcome.kind === 'already_used') {
    await auditLog({
      actionType: TWO_FACTOR_AUDIT_ACTIONS.verify_failed,
      actorUserId: opts.userId,
      targetType: 'user',
      targetId: opts.userId,
      payload: {
        userId: opts.userId,
        method: 'recovery_code',
        codeId: redeemOutcome.code.id,
        truncatedIp: opts.truncatedIp,
        reason: 'already_used',
      },
      auditReason: `User ${opts.userId} 2FA verify FAILED (method=recovery_code; reason=already_used)`,
    });
    throw new TwoFactorRecoveryCodeAlreadyUsedError(redeemOutcome.previousUsedAt);
  }

  // Success — but defensive: ensure the redeem's row.userId matches
  // the current session user. If a leaked code from another user is
  // redeemed under this session, we must NOT clear the flag (the
  // attacker would gain access). Practically the redeem result row
  // belongs to whoever the code was issued to.
  if (redeemOutcome.code.userId !== opts.userId) {
    // Defensive — should not happen at S98 (each code is bound to
    // user_id, and the hash space is 60-bit so cross-user collisions
    // are vanishingly improbable). But if it does, treat as
    // not_found from the current user's perspective.
    Sentry.captureMessage(
      `user.two_factor.recovery_code_cross_user_collision userId=${opts.userId} codeUserId=${redeemOutcome.code.userId}`,
      'error'
    );
    throw new TwoFactorRecoveryCodeNotFoundError();
  }

  // Update users.last_two_factor_used_at + clear the JWT flag.
  try {
    await db
      .update(users)
      .set({ lastTwoFactorUsedAt: opts.now, updatedAt: opts.now })
      .where(eq(users.id, opts.userId));
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor.touch_user_last_used_at_failed' },
      extra: { userId: opts.userId },
    });
  }

  try {
    await clearTwoFactorGate();
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor.unstable_update_failed' },
      extra: { userId: opts.userId },
    });
  }

  const remainingUnused = await countUnusedRecoveryCodesByUserId(opts.userId);

  await auditLog({
    actionType: TWO_FACTOR_AUDIT_ACTIONS.recovery_code_used,
    actorUserId: opts.userId,
    targetType: 'user',
    targetId: opts.userId,
    payload: {
      userId: opts.userId,
      method: 'recovery_code',
      codeId: redeemOutcome.code.id,
      remainingUnusedCount: remainingUnused,
      truncatedIp: opts.truncatedIp,
    },
    auditReason: `User ${opts.userId} 2FA recovery code redeemed (codeId=${redeemOutcome.code.id}; remaining=${remainingUnused})`,
  });

  Sentry.addBreadcrumb({
    category: 'user.two_factor',
    level: 'info',
    message: `user.two_factor.recovery_code_used userId=${opts.userId} remaining=${remainingUnused}`,
    data: { userId: opts.userId, codeId: redeemOutcome.code.id, remaining: remainingUnused },
  });

  // Q4 sign-off — send the recovery-codes-exhausted notification email
  // when the user just used their last code. Non-blocking: a send
  // failure here is logged but does not fail the sign-in success.
  if (remainingUnused === 0) {
    try {
      await sendRecoveryCodesExhaustedEmail({
        userId: opts.userId,
      });
      await auditLog({
        actionType: TWO_FACTOR_AUDIT_ACTIONS.recovery_codes_exhausted,
        actorUserId: opts.userId,
        targetType: 'user',
        targetId: opts.userId,
        payload: { userId: opts.userId, lastCodeId: redeemOutcome.code.id },
        auditReason: `User ${opts.userId} used their last 2FA recovery code (codeId=${redeemOutcome.code.id})`,
      });
      Sentry.addBreadcrumb({
        category: 'user.two_factor',
        level: 'warning',
        message: `user.two_factor.recovery_codes_exhausted userId=${opts.userId}`,
        data: { userId: opts.userId },
      });
    } catch (err) {
      Sentry.captureException(err, {
        tags: { area: 'user.two_factor.recovery_codes_exhausted_email_failed' },
        extra: { userId: opts.userId },
      });
    }
  }

  logger.info('user.two_factor.recovery_code_used', {
    user_id: opts.userId,
    code_id: redeemOutcome.code.id,
    remaining_unused: remainingUnused,
  });

  // S103 — mint trusted-device cookie + DB row when the user opted in.
  // The trust is recorded with factor='recovery_code' so future forensic
  // queries can identify trust rows backed by the weakest factor.
  if (opts.trustDeviceOptIn) {
    await tryMintTrustedDevice({
      userId: opts.userId,
      factor: 'recovery_code',
      userAgent: opts.userAgent,
      xForwardedFor: opts.xForwardedFor,
      trustedAt: opts.now,
    });
  }

  return {
    ok: true,
    kind: 'recovery_code_used',
    remainingRecoveryCodes: remainingUnused,
  };
}

// ---------------------------------------------------------------------------
// Trusted-device mint helper (S103) — non-fatal; failures don't block sign-in.
// ---------------------------------------------------------------------------

async function tryMintTrustedDevice(opts: {
  userId: number;
  factor: TrustedDeviceMintFactor;
  userAgent: string | null;
  xForwardedFor: string | null;
  trustedAt: Date;
}): Promise<void> {
  try {
    const result = await mintTrustedDeviceForUser({
      userId: opts.userId,
      factor: opts.factor,
      userAgent: opts.userAgent,
      xForwardedFor: opts.xForwardedFor,
      trustedAt: opts.trustedAt,
    });
    if (!result.ok) {
      Sentry.addBreadcrumb({
        category: 'user.trusted_device',
        level: 'warning',
        message: `trusted_device.mint_failed kind=${result.kind}`,
        data: { userId: opts.userId, kind: result.kind },
      });
      return;
    }
    const jar = await cookies();
    jar.set(TRUSTED_DEVICE_COOKIE_NAME, result.cookieValue, {
      httpOnly: true,
      secure: true,
      sameSite: TRUSTED_DEVICE_COOKIE_SAME_SITE,
      path: '/',
      maxAge: result.cookieMaxAgeSeconds,
    });
  } catch (err) {
    // Trust mint is non-fatal — the user is already signed in.
    Sentry.captureException(err, {
      tags: { area: 'user.trusted_device.mint_unexpected_throw' },
      extra: { userId: opts.userId, factor: opts.factor },
    });
  }
}

// ---------------------------------------------------------------------------
// Error serializer
// ---------------------------------------------------------------------------

const toError = makeActionErrorMapper(
  [
    TwoFactorRateLimitedError,
    TwoFactorSignInNotEnrolledError,
    TwoFactorSignInVerifyFailedError,
    TwoFactorRecoveryCodeNotFoundError,
    TwoFactorRecoveryCodeAlreadyUsedError,
    TwoFactorDecryptionFailedError,
    TwoFactorMisconfiguredError,
    TwoFactorSignInPerIpRateLimitedError,
    EmailOtpRateLimitedError,
    EmailOtpSignInNotEnrolledError,
    EmailOtpInvalidCodeError,
    EmailOtpExpiredCodeError,
    EmailOtpAlreadyConsumedError,
    EmailOtpInvalidPayloadError,
  ],
  {
    name: 'TwoFactorSignInUnknownError',
    message: 'Could not verify two-factor authentication. Please try again.',
  }
);

// ---------------------------------------------------------------------------
// Email-OTP branch (S112) — sign-in verify
//
// Mirrors the TOTP branch shape: rate-limit (its own per-userId bucket via
// the email-otp delegate) → consume the code via atomic UPDATE-then-SELECT
// → clear the JWT flag via unstable_update → audit + Sentry breadcrumb.
//
// Distinct from the TOTP branch: NO encryption-at-rest plumbing (the code
// is hash-at-rest only; verify path hashes the user input + compares). No
// recovery-code fallback (recovery codes are mechanism-agnostic; the user
// can still take the recovery_code mode branch with the same recovery codes
// minted at email-OTP enrollment time).
// ---------------------------------------------------------------------------

async function verifyEmailOtp(opts: {
  userId: number;
  formData: FormData;
  truncatedIp: string | null;
  userAgent: string | null;
  xForwardedFor: string | null;
  trustDeviceOptIn: boolean;
  now: Date;
}): Promise<SerializedVerifyTwoFactorAtSignInResult> {
  // Per-userId rate-limit (isolated from TOTP bucket per S104 codification).
  const rateOutcome = await checkEmailOtpSignInVerifyRateLimit({ userId: opts.userId });
  if (!rateOutcome.ok && rateOutcome.kind === 'limited') {
    throw new EmailOtpRateLimitedError(rateOutcome.retryAfterSeconds);
  }

  const codeRaw = opts.formData.get('code');
  if (typeof codeRaw !== 'string') {
    throw new EmailOtpInvalidPayloadError('code missing');
  }
  const normalized = normalizeEmailOtpCode(codeRaw);
  if (!normalized) {
    throw new EmailOtpInvalidCodeError();
  }
  const codeHash = hashEmailOtpCode(normalized);

  const consumeOutcome = await consumeEmailOtpCodeByHash({
    userId: opts.userId,
    codeHash,
    atTime: opts.now,
    consumedIp: opts.truncatedIp,
  });

  if (consumeOutcome.kind === 'not_found') {
    await auditLog({
      actionType: EMAIL_OTP_AUDIT_ACTIONS.signin_verify_failed,
      actorUserId: opts.userId,
      targetType: 'user',
      targetId: opts.userId,
      payload: {
        userId: opts.userId,
        method: 'email_otp',
        reason: 'not_found',
        truncatedIp: opts.truncatedIp,
      },
      auditReason: `User ${opts.userId} email-OTP sign-in verify FAILED (reason=not_found)`,
    });
    Sentry.addBreadcrumb({
      category: 'user.two_factor_email_otp',
      level: 'warning',
      message: `user.two_factor.email_otp.signin_verify_failed userId=${opts.userId} reason=not_found`,
      data: { userId: opts.userId },
    });
    throw new EmailOtpInvalidCodeError();
  }

  if (consumeOutcome.kind === 'expired') {
    await auditLog({
      actionType: EMAIL_OTP_AUDIT_ACTIONS.signin_verify_failed,
      actorUserId: opts.userId,
      targetType: 'user',
      targetId: opts.userId,
      payload: {
        userId: opts.userId,
        method: 'email_otp',
        secretId: consumeOutcome.code.id,
        reason: 'expired',
        expiresAt: consumeOutcome.expiresAt.toISOString(),
        truncatedIp: opts.truncatedIp,
      },
      auditReason: `User ${opts.userId} email-OTP sign-in verify FAILED (reason=expired)`,
    });
    throw new EmailOtpExpiredCodeError();
  }

  if (consumeOutcome.kind === 'already_consumed') {
    await auditLog({
      actionType: EMAIL_OTP_AUDIT_ACTIONS.signin_verify_failed,
      actorUserId: opts.userId,
      targetType: 'user',
      targetId: opts.userId,
      payload: {
        userId: opts.userId,
        method: 'email_otp',
        secretId: consumeOutcome.code.id,
        reason: 'already_consumed',
        previousConsumedAt: consumeOutcome.previousConsumedAt.toISOString(),
        truncatedIp: opts.truncatedIp,
      },
      auditReason: `User ${opts.userId} email-OTP sign-in verify FAILED (reason=already_consumed)`,
    });
    throw new EmailOtpAlreadyConsumedError();
  }

  // Success path — consumeOutcome.kind === 'ok'.

  try {
    await db
      .update(users)
      .set({ lastTwoFactorUsedAt: opts.now, updatedAt: opts.now })
      .where(eq(users.id, opts.userId));
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor_email_otp.touch_user_last_used_at_failed' },
      extra: { userId: opts.userId },
    });
  }

  try {
    await clearTwoFactorGate();
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor_email_otp.unstable_update_failed' },
      extra: { userId: opts.userId },
    });
  }

  await auditLog({
    actionType: EMAIL_OTP_AUDIT_ACTIONS.signin_verified,
    actorUserId: opts.userId,
    targetType: 'user',
    targetId: opts.userId,
    payload: {
      userId: opts.userId,
      method: 'email_otp',
      secretId: consumeOutcome.code.id,
      truncatedIp: opts.truncatedIp,
    },
    auditReason: `User ${opts.userId} email-OTP sign-in verify OK (secretId=${consumeOutcome.code.id})`,
  });

  // Mirror canonical TWO_FACTOR_AUDIT_ACTIONS.verified so admin observability
  // filters pick up email-OTP sign-ins alongside TOTP / WebAuthn / Push.
  await auditLog({
    actionType: TWO_FACTOR_AUDIT_ACTIONS.verified,
    actorUserId: opts.userId,
    targetType: 'user',
    targetId: opts.userId,
    payload: {
      userId: opts.userId,
      method: 'email_otp',
      secretId: consumeOutcome.code.id,
      truncatedIp: opts.truncatedIp,
    },
    auditReason: `User ${opts.userId} 2FA verify OK (method=email_otp)`,
  });

  Sentry.addBreadcrumb({
    category: 'user.two_factor_email_otp',
    level: 'info',
    message: `user.two_factor.email_otp.signin_verified userId=${opts.userId}`,
    data: { userId: opts.userId, secretId: consumeOutcome.code.id },
  });

  logger.info('user.two_factor.email_otp.signin_verified', {
    user_id: opts.userId,
    secret_id: consumeOutcome.code.id,
  });

  // S103 — mint trusted-device cookie + DB row when the user opted in.
  // Recorded with factor='email_otp' so future forensic queries can identify
  // trust rows backed by an email-deliverable factor (weaker than TOTP/
  // WebAuthn — admins may choose to disregard email-OTP-backed trust rows
  // under strict policy).
  if (opts.trustDeviceOptIn) {
    await tryMintTrustedDevice({
      userId: opts.userId,
      factor: 'email_otp',
      userAgent: opts.userAgent,
      xForwardedFor: opts.xForwardedFor,
      trustedAt: opts.now,
    });
  }

  return { ok: true, kind: 'email_otp_verified' };
}

// ---------------------------------------------------------------------------
// Email-OTP sign-in send action (S112) — separate Server Action because the
// user lands on /auth/2fa?mode=email_otp and must request a fresh code
// before they can verify. The verify action consumes the code; this action
// mints it.
// ---------------------------------------------------------------------------

export async function sendEmailOtpSignInCodeAction(
  _prev: SerializedSendEmailOtpSignInCodeResult | undefined,
  _formData: FormData
): Promise<SerializedSendEmailOtpSignInCodeResult> {
  try {
    const userId = await pendingSignInUserId();
    if (userId === null) {
      throw new EmailOtpSignInNotEnrolledError();
    }

    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const truncatedIp = truncateClientIp(xff);

    // Outer ring: per-IP rate-limit (shared surface with TOTP — a flooder
    // burning sign-in attempts from one IP across mechanisms still hits a
    // single IP-level throttle). Fail-open on Redis-dormant per S97.
    const ipRateOutcome = await checkPerIpRateLimit({
      surface: 'totp_signin_verify',
      xForwardedFor: xff,
    });
    if (!ipRateOutcome.ok && ipRateOutcome.kind === 'limited') {
      throw new TwoFactorSignInPerIpRateLimitedError(ipRateOutcome.retryAfterSeconds);
    }

    // Inner ring: per-userId send rate-limit (3/hour per Q4 sign-off).
    const sendRateOutcome = await checkEmailOtpSignInSendRateLimit({ userId });
    if (!sendRateOutcome.ok && sendRateOutcome.kind === 'limited') {
      throw new EmailOtpRateLimitedError(sendRateOutcome.retryAfterSeconds);
    }

    // Load the user's current email + name + 2FA-enrolled flag.
    const userRows = await db
      .select({
        email: users.email,
        name: users.name,
        twoFactorEnabledAt: users.twoFactorEnabledAt,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const userRow = userRows[0];
    if (!userRow || !userRow.email) {
      throw new EmailOtpSignInNotEnrolledError();
    }
    if (userRow.twoFactorEnabledAt === null || userRow.twoFactorEnabledAt === undefined) {
      // User is not enrolled in 2FA at all — the dispatcher should not have
      // routed them to email-OTP. Defensive guard.
      throw new EmailOtpSignInNotEnrolledError();
    }

    const now = new Date();
    const plaintext = generateEmailOtpCode();
    const codeHash = hashEmailOtpCode(plaintext);
    const expiresAt = computeEmailOtpExpiresAt(now);
    const generationBatchId = randomUUID();

    const insertOutcome = await insertEmailOtpCode({
      userId,
      codeHash,
      sentToEmail: userRow.email,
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
        userId,
        to: userRow.email,
        toName: userRow.name,
        code: plaintext,
        expiresAt,
        purpose: 'signin',
        generationBatchId,
      });
    } catch (err) {
      throw new EmailOtpSendFailedError(err instanceof Error ? err.message : undefined);
    }

    await auditLog({
      actionType: EMAIL_OTP_AUDIT_ACTIONS.signin_code_sent,
      actorUserId: userId,
      targetType: 'user',
      targetId: userId,
      payload: {
        userId,
        secretId: insertOutcome.id,
        sentToEmail: userRow.email,
        generationBatchId,
        truncatedIp,
        expiresAt: expiresAt.toISOString(),
      },
      auditReason: `User ${userId} requested email-OTP sign-in code (secretId=${insertOutcome.id})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.two_factor_email_otp',
      level: 'info',
      message: `user.two_factor.email_otp.signin_code_sent userId=${userId}`,
      data: { userId, secretId: insertOutcome.id, generationBatchId },
    });

    logger.info('user.two_factor.email_otp.signin_code_sent', {
      user_id: userId,
      secret_id: insertOutcome.id,
      generation_batch_id: generationBatchId,
    });

    return {
      ok: true,
      kind: 'signin_code_sent',
      sentToEmail: userRow.email,
      expiresAt: expiresAt.toISOString(),
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor_email_otp.signin.send' } });
    if (
      err instanceof EmailOtpSignInNotEnrolledError ||
      err instanceof EmailOtpRateLimitedError ||
      err instanceof EmailOtpPersistFailedError ||
      err instanceof EmailOtpSendFailedError ||
      err instanceof TwoFactorSignInPerIpRateLimitedError
    ) {
      return { ok: false, name: err.name, message: err.message };
    }
    return {
      ok: false,
      name: 'EmailOtpSignInSendUnknownError',
      message:
        'Could not send the email-OTP sign-in code. Please try again, or contact support@example.com if the issue persists.',
    };
  }
}
