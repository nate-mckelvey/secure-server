/**
 * apps/web/app/auth/reset-password/actions.ts
 *
 * S256 Path PE-3 — confirm-phase Server Action for the credentials
 * password-reset flow: the POST-redeem half of the GET-render +
 * POST-redeem split (S95 email-client-prefetch defense; the GET page
 * loader is read-only).
 *
 * Flow:
 *   1. Dormancy gate — isCredentialsLoginEnabled() off ⇒ refuse.
 *   2. Validate the submitted password (CREDENTIALS_PASSWORD_MIN_LENGTH
 *      8 … PASSWORD_MAX_LENGTH 256; confirm-field match). BEFORE any
 *      token work — a malformed submission must not consume the token.
 *   3. Per-IP rate limit (credentials_password_reset_confirm, 10/h).
 *   4. Atomic redeem by hash (race-safe UPDATE-then-SELECT, the S95/S97
 *      primitive), then kind-check: a redeemed token of ANY OTHER kind
 *      surfaces as the uniform invalid-link failure (the S113 email-OTP
 *      cross-enum REJECT placement — redeem-then-check; a consumed
 *      wrong-kind token fails safe, its surface treats it as spent).
 *   5. hashPasswordBcrypt → UPSERT user_credentials (creates the row for
 *      never-imported users; clears failed_attempt_count/locked_until —
 *      a proven email-control reset ends a lockout;
 *      imported_from_legacy_at untouched).
 *   6. Soft-invalidate ALL other outstanding credentials_password_reset
 *      tokens for the user (expires_at = now).
 *   7. Bump users.session_version_bumped_at — the S93 substrate: every
 *      session whose JWT predates the bump is force-reauthed. The
 *      resetter signs in fresh with the new password; no
 *      unstable_update (unlike S97, the typical caller here is signed
 *      OUT).
 *   8. security_events + audit rows; uniform failure copy throughout.
 *
 * Steps 6-7 are best-effort AFTER the password is set: their failure is
 * flagged (medium security event) but does not fail the action — the
 * user's new password IS live, and surfacing an error would push them
 * into a confusing re-request loop.
 *
 * S88 / recipient-PII rule: password plaintext, bcrypt hash, and email
 * NEVER enter payloads; userId + tokenId are the audit keys.
 */

'use server';

import { headers } from 'next/headers';
import * as Sentry from '@sentry/nextjs';

import { auditLog } from '@/lib/audit-log';
import { sendSecurityAlert } from '@/lib/security-alerts';
import { checkPerIpRateLimit } from '@/lib/rate-limit/per-ip';
import { isCredentialsLoginEnabled } from '@/lib/credentials-auth/credentials-login-flag';
import {
  CREDENTIALS_PASSWORD_MIN_LENGTH,
  CREDENTIALS_PASSWORD_RESET_TOKEN_KIND,
  PASSWORD_MAX_LENGTH,
  adminScopedQuery,
  hashCredentialsPasswordResetToken,
  hashPasswordBcrypt,
  logger,
  truncateClientIp,
} from '@client/shared';
import {
  db,
  eq,
  expireOutstandingAccountSecurityTokensForUser,
  redeemAccountSecurityTokenByHash,
  upsertUserCredentialBcrypt,
  users,
} from '@client/db';

import {
  ResetPasswordInvalidLinkError,
  ResetPasswordPersistFailedError,
  ResetPasswordRateLimitedError,
  ResetPasswordUnavailableError,
  ResetPasswordValidationError,
  type SerializedResetPasswordResult,
} from './_lib/action-types';

export async function resetCredentialsPasswordAction(
  _prev: SerializedResetPasswordResult | undefined,
  formData: FormData
): Promise<SerializedResetPasswordResult> {
  try {
    // ---- 1. Dormancy gate ----
    if (!isCredentialsLoginEnabled()) {
      throw new ResetPasswordUnavailableError();
    }

    // ---- 2. Input validation (before ANY token work) ----
    const tokenRaw = formData.get('token');
    if (typeof tokenRaw !== 'string' || tokenRaw.trim().length === 0) {
      throw new ResetPasswordInvalidLinkError();
    }
    const plaintext = tokenRaw.trim();

    const password = formData.get('password');
    const passwordConfirm = formData.get('passwordConfirm');
    if (typeof password !== 'string' || password.length < CREDENTIALS_PASSWORD_MIN_LENGTH) {
      throw new ResetPasswordValidationError(
        `Password must be at least ${CREDENTIALS_PASSWORD_MIN_LENGTH} characters.`
      );
    }
    if (password.length > PASSWORD_MAX_LENGTH) {
      throw new ResetPasswordValidationError(
        `Password must be at most ${PASSWORD_MAX_LENGTH} characters.`
      );
    }
    if (password !== passwordConfirm) {
      throw new ResetPasswordValidationError('Passwords do not match.');
    }

    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const redeemedIp = truncateClientIp(xff);

    // ---- 3. Per-IP rate limit ----
    const ipOutcome = await checkPerIpRateLimit({
      surface: 'credentials_password_reset_confirm',
      xForwardedFor: xff,
    });
    if (!ipOutcome.ok && ipOutcome.kind === 'limited') {
      await sendSecurityAlert({
        eventType: 'auth.credentials_password_reset_confirm_rate_limited',
        severity: 'low',
        payload: { retryAfterSeconds: ipOutcome.retryAfterSeconds },
      });
      throw new ResetPasswordRateLimitedError(ipOutcome.retryAfterSeconds);
    }

    // ---- 4. Atomic redeem + kind check ----
    const now = new Date();
    const hash = hashCredentialsPasswordResetToken(plaintext);
    const outcome = await redeemAccountSecurityTokenByHash({ hash, redeemedAt: now, redeemedIp });

    if (outcome.kind === 'not_found' || outcome.kind === 'expired') {
      await sendSecurityAlert({
        eventType: 'auth.credentials_password_reset_failure',
        severity: 'low',
        payload: { reason: outcome.kind },
      });
      throw new ResetPasswordInvalidLinkError();
    }

    const token = outcome.token;

    if (token.kind !== CREDENTIALS_PASSWORD_RESET_TOKEN_KIND) {
      // Cross-enum REJECT (S113 placement): a different-kind token at
      // this hash surfaces as the uniform invalid-link failure. If the
      // redeem above consumed it ('ok'), it fails safe — spent without
      // its surface action.
      await sendSecurityAlert({
        eventType: 'auth.credentials_password_reset_failure',
        severity: 'low',
        payload: { reason: 'wrong_kind' },
        actorUserId: token.userId,
      });
      throw new ResetPasswordInvalidLinkError();
    }

    if (outcome.kind === 'already_redeemed') {
      // NOT idempotent-success (unlike S97 force-reauth): a second POST
      // must never silently "succeed" with a different password.
      await sendSecurityAlert({
        eventType: 'auth.credentials_password_reset_failure',
        severity: 'low',
        payload: { reason: 'already_redeemed' },
        actorUserId: token.userId,
      });
      throw new ResetPasswordInvalidLinkError();
    }

    // ---- 5. Set the new credential (UPSERT — creates row if absent) ----
    const newHash = await hashPasswordBcrypt(password);
    const upsert = await upsertUserCredentialBcrypt({
      userId: token.userId,
      passwordHash: newHash,
      now,
    });
    if (!upsert.ok) {
      await sendSecurityAlert({
        eventType: 'auth.credentials_password_reset_persist_failed',
        severity: 'medium',
        payload: { step: 'upsert_credential', accountSecurityTokenId: token.id },
        actorUserId: token.userId,
      });
      throw new ResetPasswordPersistFailedError();
    }

    // ---- 6. Invalidate other outstanding reset tokens (best-effort) ----
    const expireOutcome = await expireOutstandingAccountSecurityTokensForUser({
      userId: token.userId,
      kind: CREDENTIALS_PASSWORD_RESET_TOKEN_KIND,
      excludeTokenId: token.id,
      now,
    });
    if (!expireOutcome.ok) {
      await sendSecurityAlert({
        eventType: 'auth.credentials_password_reset_bookkeeping_failed',
        severity: 'medium',
        payload: { step: 'expire_outstanding_tokens', accountSecurityTokenId: token.id },
        actorUserId: token.userId,
      });
    }

    // ---- 7. Session bump (best-effort) — force-reauth other sessions ----
    let sessionBumped = true;
    try {
      await adminScopedQuery('auth.credentials_password_reset.bump_session_version', async () =>
        db
          .update(users)
          .set({ sessionVersionBumpedAt: now, updatedAt: now })
          .where(eq(users.id, token.userId))
      );
    } catch (bumpErr) {
      sessionBumped = false;
      Sentry.captureException(bumpErr, {
        tags: { area: 'auth.credentials_password_reset.session_bump_failed' },
        extra: { userId: token.userId },
      });
      await sendSecurityAlert({
        eventType: 'auth.credentials_password_reset_bookkeeping_failed',
        severity: 'medium',
        payload: { step: 'session_version_bump', accountSecurityTokenId: token.id },
        actorUserId: token.userId,
      });
    }

    // ---- 8. Security event + audit + observability ----
    await sendSecurityAlert({
      eventType: 'auth.credentials_password_reset_success',
      severity: 'low',
      payload: {
        accountSecurityTokenId: token.id,
        credentialCreated: upsert.created,
        outstandingTokensExpired: expireOutcome.ok ? expireOutcome.expiredCount : null,
        sessionBumped,
      },
      actorUserId: token.userId,
    });

    await auditLog({
      actionType: 'auth.credentials_password_reset.completed',
      actorUserId: token.userId,
      targetType: 'user',
      targetId: token.userId,
      payload: {
        userId: token.userId,
        accountSecurityTokenId: token.id,
        redeemedIp,
        credentialCreated: upsert.created,
        outstandingTokensExpired: expireOutcome.ok ? expireOutcome.expiredCount : null,
        sessionBumped,
      },
      auditReason: `Password reset completed via /auth/reset-password (userId=${token.userId}; tokenId=${token.id}; credentialCreated=${upsert.created})`,
    });

    logger.info('auth.credentials_password_reset.completed', {
      user_id: token.userId,
      account_security_token_id: token.id,
      credential_created: upsert.created,
    });

    return { ok: true, kind: 'password_updated' };
  } catch (err) {
    if (
      err instanceof ResetPasswordUnavailableError ||
      err instanceof ResetPasswordInvalidLinkError ||
      err instanceof ResetPasswordValidationError ||
      err instanceof ResetPasswordRateLimitedError ||
      err instanceof ResetPasswordPersistFailedError
    ) {
      return { ok: false, name: err.name, message: err.message };
    }
    Sentry.captureException(err, {
      tags: { area: 'auth.credentials_password_reset.confirm' },
    });
    return {
      ok: false,
      name: 'ResetPasswordUnknownError',
      message:
        'Could not complete the password reset. Try the link again, or request a fresh one from the Forgot password page.',
    };
  }
}
