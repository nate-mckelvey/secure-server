/**
 * apps/web/app/account/security/2fa/disable/confirm/actions.ts
 *
 * S98 original / S99 SECOND-FACTOR GATE — confirm-phase Server Action for
 * the disable-2FA email-confirm flow. Closes NEW carry-95.
 *
 * Flow (S99 — two defense layers):
 *   1. (S99) Per-IP rate-limit outer ring.
 *   2. Atomic redeem of the account_security_tokens row (kind=
 *      'two_factor_disable') — proves the user clicked the email link.
 *   3. (S99) Read form `mode` discriminator: 'totp' | 'recovery_code'.
 *   4. (S99) Load active user_2fa_secrets row. If no active secret, the
 *      user has nothing to disable — surface TwoFactorNotEnrolledError.
 *   5. (S99) Verify second factor:
 *      - TOTP path: decrypt secret + verifyTotpCode with ±1 step tolerance.
 *      - recovery path: hashRecoveryCode + atomic redeem via the SHARED
 *        redeemRecoveryCodeByHash (cross-flow consumption with /auth/2fa).
 *   6. (S99) On second-factor failure: write audit row
 *      `user.two_factor.disable_second_factor_failed` + throw typed
 *      error. DO NOT proceed to step 7.
 *   7. (S98 existing): disable secret + delete unused codes + flip
 *      enabled_at + bump session_version_bumped_at + renewSessionAuthTime.
 *   8. (S98 existing, S99 extended): audit row `user.two_factor.disabled`
 *      now records `disableMethod`.
 *
 * S99 codification — NESTED stepped-up authentication:
 *   Self-service disable requires BOTH email proof AND second-factor
 *   proof. Two defense layers stack: a compromised email alone cannot
 *   disable 2FA. The carry-93 admin force-disable path is the canonical
 *   escape hatch when both layers fail (e.g. lost authenticator AND
 *   exhausted recovery codes).
 *
 * S99 codification — CROSS-FLOW recovery code consumption:
 *   Recovery codes redeemed here use the SAME atomic-redeem helper as
 *   /auth/2fa. A code consumed at disable-confirm marks itself used and
 *   cannot subsequently work at /auth/2fa (and vice versa). The
 *   Wave 6 cross-cutting test asserts this end-to-end.
 *
 * Plaintext leak surface (S95 + S98 + S99 codification):
 *   The audit-log payloads INCLUDE `disableMethod` + EXCLUDE the
 *   attempted TOTP code value + EXCLUDE the attempted recovery code
 *   plaintext. The shared atomic-redeem helper handles recovery code
 *   plaintext at the perimeter; the action layer never re-reads it.
 */

'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

import { currentVerifiedUserId } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import { checkPerIpRateLimit } from '@/lib/rate-limit/per-ip';
import {
  getTotpEncryptionKeyOrThrow,
  getTotpEncryptionKeySecondaryOrNull,
} from '@/lib/totp-encryption-key';
import { renewSessionAuthTime } from '@/lib/session-updates';
import {
  TWO_FACTOR_AUDIT_ACTIONS,
  adminScopedQuery,
  base32Decode,
  decryptWithFallback,
  hashAccountSecurityToken,
  hashRecoveryCode,
  logger,
  normalizeRecoveryCode,
  truncateClientIp,
  verifyTotpCode,
} from '@client/shared';
import {
  db,
  deleteAllEmailOtpCodesByUserId,
  deleteAllPushSubscriptionsByUserId,
  deleteAllTrustedDevicesByUserId,
  deleteAllWebauthnCredentialsByUserId,
  disableActiveUser2faSecretByUserId,
  deleteUnusedRecoveryCodesByUserId,
  eq,
  loadActiveUser2faSecretByUserId,
  redeemAccountSecurityTokenByHash,
  redeemRecoveryCodeByHash,
  users,
} from '@client/db';

import {
  TwoFactorConfirmTokenExpiredError,
  TwoFactorConfirmTokenNotFoundError,
  TwoFactorDecryptionFailedError,
  TwoFactorDisablePerIpRateLimitedError,
  TwoFactorDisableSecondFactorMissingError,
  TwoFactorDisableSecondFactorVerifyFailedError,
  TwoFactorMisconfiguredError,
  TwoFactorMissingConfirmTokenError,
  TwoFactorNotEnrolledError,
  TwoFactorRecoveryCodeAlreadyUsedAtDisableError,
  TwoFactorRecoveryCodeNotFoundError,
  type SerializedDisableTwoFactorConfirmResult,
} from '../../_lib/action-types';
import { makeActionErrorMapper } from '@/lib/action-errors';

const REVALIDATE_PATH = '/account/security';

type DisableMethod = 'totp' | 'recovery_code';

export async function confirmDisableTwoFactorAction(
  _prev: SerializedDisableTwoFactorConfirmResult | undefined,
  formData: FormData
): Promise<SerializedDisableTwoFactorConfirmResult> {
  try {
    const tokenRaw = formData.get('token');
    if (typeof tokenRaw !== 'string' || tokenRaw.trim().length === 0) {
      throw new TwoFactorMissingConfirmTokenError();
    }
    const plaintext = tokenRaw.trim();
    const hash = hashAccountSecurityToken(plaintext);

    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const redeemedIp = truncateClientIp(xff);

    // S99 — per-IP rate-limit outer ring.
    const ipRateOutcome = await checkPerIpRateLimit({
      surface: 'totp_disable_confirm',
      xForwardedFor: xff,
    });
    if (!ipRateOutcome.ok && ipRateOutcome.kind === 'limited') {
      Sentry.addBreadcrumb({
        category: 'rate_limit',
        level: 'warning',
        message: `per_ip_totp_disable_confirm.limited retryAfter=${ipRateOutcome.retryAfterSeconds}`,
        data: { truncatedIp: redeemedIp, retryAfterSeconds: ipRateOutcome.retryAfterSeconds },
      });
      throw new TwoFactorDisablePerIpRateLimitedError(ipRateOutcome.retryAfterSeconds);
    }

    const now = new Date();
    // Weakening 2FA from an emailed link also needs the owner's own fully
    // verified session: possession of the mailbox alone must not be enough.
    const sessionUserId = await currentVerifiedUserId();
    if (sessionUserId === null) throw new TwoFactorConfirmTokenNotFoundError();

    const outcome = await redeemAccountSecurityTokenByHash({
      hash,
      redeemedAt: now,
      redeemedIp,
    });

    if (outcome.kind === 'not_found') throw new TwoFactorConfirmTokenNotFoundError();
    if (outcome.kind === 'expired')
      throw new TwoFactorConfirmTokenExpiredError(outcome.token.expiresAt);

    const token = outcome.token;
    if (token.kind !== 'two_factor_disable') {
      // Mismatched token kind — surface as not-found rather than leaking
      // that a DIFFERENT-kind token exists at this hash.
      throw new TwoFactorConfirmTokenNotFoundError();
    }
    if (token.userId !== sessionUserId) throw new TwoFactorConfirmTokenNotFoundError();

    if (outcome.kind === 'already_redeemed') {
      // Idempotent — the prior redeem already did the disable + delete +
      // bump + audit. No second-factor re-verify; nothing to undo.
      return { ok: true, kind: 'disable_already_confirmed' };
    }

    // ---- S99 — Second-factor verify (NESTED stepped-up auth) ----
    // Token redeem succeeded. NOW we require a fresh TOTP or recovery
    // code BEFORE we touch the secret rows. This is the load-bearing
    // defense vs the compromised-email attack vector.
    const disableMethod = await verifySecondFactor({
      userId: token.userId,
      formData,
      truncatedIp: redeemedIp,
      now,
    });

    // ---- S98 existing — disable + delete + flip + bump + same-session ----

    // 1. Disable the secret
    const disableOutcome = await disableActiveUser2faSecretByUserId({
      userId: token.userId,
      disabledAt: now,
    });
    if (!disableOutcome.ok) {
      throw new Error(
        disableOutcome.error instanceof Error
          ? disableOutcome.error.message
          : 'disable secret failed'
      );
    }

    // 2. Drop unused recovery codes
    const deleteOutcome = await deleteUnusedRecoveryCodesByUserId(token.userId);
    if (!deleteOutcome.ok) {
      throw new Error(
        deleteOutcome.error instanceof Error
          ? deleteOutcome.error.message
          : 'delete recovery codes failed'
      );
    }

    // 2b. S102 — also clear ALL webauthn credentials. Codifies
    //     "any full 2FA disable touches ALL enrolled methods" (clones
    //     the admin-force-disable + GDPR cascade approach). Without this,
    //     a user who disables TOTP but has webauthn enrolled would end up
    //     in a half-state where two_factor_enabled_at = NULL but webauthn
    //     credentials remain — middleware would still gate on
    //     requires2faVerification.
    const deleteWebauthnOutcome = await deleteAllWebauthnCredentialsByUserId(token.userId);
    if (!deleteWebauthnOutcome.ok) {
      throw new Error(
        deleteWebauthnOutcome.error instanceof Error
          ? deleteWebauthnOutcome.error.message
          : 'delete webauthn credentials failed'
      );
    }

    // 2c. S103 — also clear ALL trusted-device rows. Extends the S102
    //     "any 2FA full-disable touches ALL enrolled methods" pattern to
    //     N=3 (TOTP + WebAuthn + Trusted-device). Without this a user who
    //     fully disables 2FA but has trusted-device rows would end up with
    //     dangling rows that no longer correspond to an enrolled 2FA
    //     factor (the cookie HMAC + DB lookup at /api/auth/trusted-device-
    //     bypass would still succeed even though 2FA is off).
    const deleteTrustedDevicesOutcome = await deleteAllTrustedDevicesByUserId(token.userId);
    if (!deleteTrustedDevicesOutcome.ok) {
      throw new Error(
        deleteTrustedDevicesOutcome.error instanceof Error
          ? deleteTrustedDevicesOutcome.error.message
          : 'delete trusted devices failed'
      );
    }

    // 2d. S105 — also clear ALL push subscription rows. Extends the S103
    //     "all-methods-cleared" pattern to N=4 — PRODUCTION-CANONICAL
    //     (TOTP + WebAuthn + Trusted-device + Push). Without this a user
    //     who fully disables 2FA but has push subscriptions enrolled would
    //     still receive sign-in pushes for an account where 2FA is off.
    const deletePushOutcome = await deleteAllPushSubscriptionsByUserId(token.userId);
    if (!deletePushOutcome.ok) {
      throw new Error(
        deletePushOutcome.error instanceof Error
          ? deletePushOutcome.error.message
          : 'delete push subscriptions failed'
      );
    }

    // 2e. S114 — also clear ALL email-OTP secret rows. Extends the S105
    //     "all-methods-cleared" pattern to N=5 — FUNCTIONAL CLOSURE
    //     (TOTP + WebAuthn + Trusted-device + Push + Email-OTP). Without
    //     this a user with email-OTP enrolled alongside TOTP would end
    //     up with dangling email-OTP rows after a TOTP-disable, which is
    //     the symmetric mirror of the email-OTP-disable cascade clearing
    //     TOTP rows. Codified Q4=YES at S114 W1 sign-off.
    const deleteEmailOtpOutcome = await deleteAllEmailOtpCodesByUserId(token.userId);
    if (!deleteEmailOtpOutcome.ok) {
      throw new Error(
        deleteEmailOtpOutcome.error instanceof Error
          ? deleteEmailOtpOutcome.error.message
          : 'delete email-OTP codes failed'
      );
    }

    // 3. Flip users.two_factor_enabled_at + bump session_version_bumped_at
    await adminScopedQuery('user.two_factor.disable.update_users', async () =>
      db
        .update(users)
        .set({
          twoFactorEnabledAt: null,
          sessionVersionBumpedAt: now,
          updatedAt: now,
        })
        .where(eq(users.id, token.userId))
    );

    // 4. SAME-SESSION-PRESERVATION — refresh the current device's JWT
    //    so the bump doesn't kick the user out. Cross-user isolation:
    //    skip if the current session belongs to a different user.
    await maybeRefreshCurrentSession(token.userId);

    // 5. Audit + Sentry + logger (S99: payload extended with disableMethod;
    //    S114: extended with deletedEmailOtpRows for all-methods-cleared parity)
    await auditLog({
      actionType: TWO_FACTOR_AUDIT_ACTIONS.disabled,
      targetType: 'user',
      targetId: token.userId,
      payload: {
        userId: token.userId,
        accountSecurityTokenId: token.id,
        redeemedIp,
        deletedRecoveryCodes: deleteOutcome.deletedRows,
        deletedWebauthnCredentials: deleteWebauthnOutcome.deletedRows,
        deletedTrustedDevices: deleteTrustedDevicesOutcome.deletedRows,
        deletedPushSubscriptions: deletePushOutcome.deletedRows,
        deletedEmailOtpRows: deleteEmailOtpOutcome.deletedRows,
        disabledSecretRows: disableOutcome.disabledRows,
        disableMethod,
      },
      auditReason: `User ${token.userId} 2FA disabled via email-confirm + ${disableMethod} (tokenId=${token.id})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.two_factor',
      level: 'info',
      message: `user.two_factor.disabled userId=${token.userId} tokenId=${token.id} method=${disableMethod}`,
    });

    logger.info('user.two_factor.disabled', {
      user_id: token.userId,
      account_security_token_id: token.id,
      disable_method: disableMethod,
    });

    revalidatePath(REVALIDATE_PATH);
    return { ok: true, kind: 'disable_confirmed', disableMethod };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor.disable_confirm' } });
    return toError(err);
  }
}

// ---------------------------------------------------------------------------
// Second-factor verify — NESTED stepped-up auth (S99 carry-95)
// ---------------------------------------------------------------------------

async function verifySecondFactor(opts: {
  userId: number;
  formData: FormData;
  truncatedIp: string | null;
  now: Date;
}): Promise<DisableMethod> {
  const rawMode = opts.formData.get('mode');
  const mode: DisableMethod = rawMode === 'recovery_code' ? 'recovery_code' : 'totp';

  // Load active secret. If none, there's nothing to disable AND no path
  // to TOTP verify (recovery codes only exist alongside an active secret).
  const secretOutcome = await loadActiveUser2faSecretByUserId(opts.userId);
  if (secretOutcome.status !== 'active') {
    throw new TwoFactorNotEnrolledError();
  }

  if (mode === 'totp') {
    const code = opts.formData.get('code');
    if (typeof code !== 'string' || code.trim().length === 0) {
      throw new TwoFactorDisableSecondFactorMissingError();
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
      throw new TwoFactorDecryptionFailedError(
        err instanceof Error ? err.message : 'decrypt failed'
      );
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
      await writeDisableSecondFactorFailedAudit({
        userId: opts.userId,
        method: 'totp',
        truncatedIp: opts.truncatedIp,
        reason: 'totp_verify_failed',
      });
      throw new TwoFactorDisableSecondFactorVerifyFailedError();
    }

    return 'totp';
  }

  // mode === 'recovery_code'
  const codeRaw = opts.formData.get('recovery_code');
  if (typeof codeRaw !== 'string' || codeRaw.trim().length === 0) {
    throw new TwoFactorDisableSecondFactorMissingError();
  }
  const normalized = normalizeRecoveryCode(codeRaw);
  if (!normalized) {
    await writeDisableSecondFactorFailedAudit({
      userId: opts.userId,
      method: 'recovery_code',
      truncatedIp: opts.truncatedIp,
      reason: 'malformed_input',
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
    await writeDisableSecondFactorFailedAudit({
      userId: opts.userId,
      method: 'recovery_code',
      truncatedIp: opts.truncatedIp,
      reason: 'not_found',
    });
    throw new TwoFactorRecoveryCodeNotFoundError();
  }

  if (redeemOutcome.kind === 'already_used') {
    await writeDisableSecondFactorFailedAudit({
      userId: opts.userId,
      method: 'recovery_code',
      truncatedIp: opts.truncatedIp,
      reason: 'already_used',
      codeId: redeemOutcome.code.id,
    });
    throw new TwoFactorRecoveryCodeAlreadyUsedAtDisableError(redeemOutcome.previousUsedAt);
  }

  // Defensive cross-user check (S98 codification).
  if (redeemOutcome.code.userId !== opts.userId) {
    Sentry.captureMessage(
      `user.two_factor.disable_recovery_code_cross_user_collision userId=${opts.userId} codeUserId=${redeemOutcome.code.userId}`,
      'error'
    );
    throw new TwoFactorRecoveryCodeNotFoundError();
  }

  return 'recovery_code';
}

async function writeDisableSecondFactorFailedAudit(opts: {
  userId: number;
  method: 'totp' | 'recovery_code';
  truncatedIp: string | null;
  reason: string;
  codeId?: number;
}): Promise<void> {
  await auditLog({
    actionType: TWO_FACTOR_AUDIT_ACTIONS.disable_second_factor_failed,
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
    auditReason: `User ${opts.userId} 2FA disable-confirm second-factor FAILED (method=${opts.method}; reason=${opts.reason})`,
  });
  Sentry.addBreadcrumb({
    category: 'user.two_factor',
    level: 'warning',
    message: `user.two_factor.disable_second_factor_failed userId=${opts.userId} method=${opts.method} reason=${opts.reason}`,
    data: { userId: opts.userId, method: opts.method, reason: opts.reason },
  });
}

async function maybeRefreshCurrentSession(subjectUserId: number): Promise<void> {
  try {
    await renewSessionAuthTime(subjectUserId);
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor.disable.session_refresh_failed' },
      extra: { subjectUserId },
    });
  }
}

const toError = makeActionErrorMapper(
  [
    TwoFactorMissingConfirmTokenError,
    TwoFactorConfirmTokenNotFoundError,
    TwoFactorConfirmTokenExpiredError,
    TwoFactorDisablePerIpRateLimitedError,
    TwoFactorNotEnrolledError,
    TwoFactorDisableSecondFactorMissingError,
    TwoFactorDisableSecondFactorVerifyFailedError,
    TwoFactorRecoveryCodeNotFoundError,
    TwoFactorRecoveryCodeAlreadyUsedAtDisableError,
    TwoFactorDecryptionFailedError,
    TwoFactorMisconfiguredError,
  ],
  {
    name: 'TwoFactorDisableConfirmUnknownError',
    message: 'Could not complete the disable-2FA action. Please try the link again.',
  }
);
