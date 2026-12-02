/**
 * apps/web/app/auth/forgot-password/actions.ts
 *
 * S256 Path PE-3 — request-phase Server Action for the credentials
 * forgot-password flow (scope v2 D3v2; clones the S97 request action
 * with the public-surface amendments below).
 *
 * Flow:
 *   1. Dormancy gate — isCredentialsLoginEnabled() off ⇒ refuse (the
 *      page itself 404s first; this is the defense-in-depth layer that
 *      makes the action unusable even if invoked directly).
 *   2. Normalize the email (normalizeCredentialsEmail — the legacy
 *      Laminas identity: trim + lowercase).
 *   3. Per-IP rate limit (credentials_password_reset_request, 10/h).
 *   4. users-row lookup by email (a user_credentials row is NOT
 *      required — reset is how never-imported users mint one).
 *   5. Per-USER budget (5/24h keyed by the RESOLVED userId).
 *   6. Mint token (256-bit CSPRNG → SHA-256 at rest) + INSERT under
 *      kind='credentials_password_reset' + email the link.
 *   7. Audit row + Sentry breadcrumb + logger.
 *
 * ENUMERATION-SAFETY CONTRACT (the load-bearing difference from S97,
 * which runs signed-in): EVERY well-formed submission returns the SAME
 * constant response — unknown email, deleted user, rate-limited (either
 * ring), email-send failure. Failure modes SILENT-DROP behind the
 * constant response and surface ONLY as security_events / Sentry. A
 * response-shape or error-path difference would be an account-existence
 * oracle.
 *
 * S88 / recipient-PII rule (PE-2 doctrine): the submitted email, the
 * token plaintext, and the password NEVER enter audit_log /
 * security_events payloads, Sentry, or logger lines. userId + tokenId
 * are the durable audit keys.
 *
 * Timing note: the account-exists path does strictly more work (INSERT +
 * Resend roundtrip) than the unknown-email path. Accepted residual risk,
 * consistent with industry practice for forgot-password forms — the
 * per-IP 10/h budget caps measurement attempts from one /16 long before
 * a timing signal separates from SMTP/network jitter.
 */

'use server';

import { headers } from 'next/headers';
import * as Sentry from '@sentry/nextjs';

import { auditLog } from '@/lib/audit-log';
import { sendSecurityAlert } from '@/lib/security-alerts';
import { checkPerIpRateLimit } from '@/lib/rate-limit/per-ip';
import { checkCredentialsPasswordResetRateLimit } from '@/lib/rate-limit/credentials-password-reset-rate-limit';
import { isCredentialsLoginEnabled } from '@/lib/credentials-auth/credentials-login-flag';
import {
  CREDENTIALS_PASSWORD_RESET_TOKEN_KIND,
  computeCredentialsPasswordResetTokenExpiry,
  generateCredentialsPasswordResetToken,
  logger,
  normalizeCredentialsEmail,
  truncateClientIp,
} from '@client/shared';
import { findPasswordResetUserByEmail, insertAccountSecurityToken } from '@client/db';

import {
  PASSWORD_RESET_CONSTANT_RESPONSE,
  PasswordResetUnavailableError,
  type SerializedRequestPasswordResetResult,
} from './_lib/action-types';
import { sendPasswordResetEmail } from './_lib/send-password-reset-email';

export async function requestCredentialsPasswordResetAction(
  _prev: SerializedRequestPasswordResetResult | undefined,
  formData: FormData
): Promise<SerializedRequestPasswordResetResult> {
  try {
    // ---- 1. Dormancy gate (defense-in-depth under the page 404) ----
    if (!isCredentialsLoginEnabled()) {
      throw new PasswordResetUnavailableError();
    }

    // ---- 2. Normalize. Malformed input gets the constant response too
    // (the form is client-validated; a hand-crafted POST learns nothing).
    const email = normalizeCredentialsEmail(formData.get('email'));
    if (!email) {
      return PASSWORD_RESET_CONSTANT_RESPONSE;
    }

    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const requestedIp = truncateClientIp(xff);

    // ---- 3. Per-IP outer ring (10/h) — SILENT DROP on limited ----
    const ipOutcome = await checkPerIpRateLimit({
      surface: 'credentials_password_reset_request',
      xForwardedFor: xff,
    });
    if (!ipOutcome.ok && ipOutcome.kind === 'limited') {
      await sendSecurityAlert({
        eventType: 'auth.credentials_password_reset_rate_limited',
        severity: 'low',
        payload: { scope: 'per_ip', retryAfterSeconds: ipOutcome.retryAfterSeconds },
      });
      return PASSWORD_RESET_CONSTANT_RESPONSE;
    }

    // ---- 4. users-row lookup. Unknown / deleted → constant response ----
    const lookup = await findPasswordResetUserByEmail(email);
    if (!lookup.ok) {
      // DB unavailable — fail CLOSED behind the constant response.
      await sendSecurityAlert({
        eventType: 'auth.credentials_password_reset_lookup_failed',
        severity: 'medium',
        payload: {},
      });
      return PASSWORD_RESET_CONSTANT_RESPONSE;
    }
    const user = lookup.user;
    if (!user || user.deletedAt !== null) {
      return PASSWORD_RESET_CONSTANT_RESPONSE;
    }

    // ---- 5. Per-user inner ring (5/24h) — SILENT DROP on limited ----
    const userOutcome = await checkCredentialsPasswordResetRateLimit({ userId: user.userId });
    if (!userOutcome.ok && userOutcome.kind === 'limited') {
      await sendSecurityAlert({
        eventType: 'auth.credentials_password_reset_rate_limited',
        severity: 'low',
        payload: { scope: 'per_user', retryAfterSeconds: userOutcome.retryAfterSeconds },
        actorUserId: user.userId,
      });
      return PASSWORD_RESET_CONSTANT_RESPONSE;
    }

    // ---- 6. Mint + INSERT + email ----
    const now = new Date();
    const expiresAt = computeCredentialsPasswordResetTokenExpiry(now);
    const generated = generateCredentialsPasswordResetToken();

    const insertOutcome = await insertAccountSecurityToken({
      hash: generated.hash,
      userId: user.userId,
      kind: CREDENTIALS_PASSWORD_RESET_TOKEN_KIND,
      requestSource: 'self_service',
      requestedIp,
      issuedAt: now,
      expiresAt,
    });
    if (!insertOutcome.ok) {
      await sendSecurityAlert({
        eventType: 'auth.credentials_password_reset_persist_failed',
        severity: 'medium',
        payload: {},
        actorUserId: user.userId,
      });
      return PASSWORD_RESET_CONSTANT_RESPONSE;
    }
    const tokenId = insertOutcome.id;

    const sendOutcome = await sendPasswordResetEmail({
      userId: user.userId,
      userEmail: user.email,
      userName: user.name,
      resetTokenPlaintext: generated.plaintext,
      expiresAt,
    });
    if (!sendOutcome.ok) {
      // Row stays — unusable without the email link; expires in 1h.
      // Constant response regardless (enumeration safety).
      Sentry.captureException(
        new Error(`credentials_password_reset email send failed: ${sendOutcome.reason}`),
        {
          tags: { area: 'auth.credentials_password_reset.email_send_failed' },
          extra: { userId: user.userId, tokenId },
        }
      );
      await sendSecurityAlert({
        eventType: 'auth.credentials_password_reset_email_send_failed',
        severity: 'medium',
        payload: { accountSecurityTokenId: tokenId },
        actorUserId: user.userId,
      });
      return PASSWORD_RESET_CONSTANT_RESPONSE;
    }

    // ---- 7. Audit + observability (NO email / NO plaintext — S88) ----
    await auditLog({
      actionType: 'auth.credentials_password_reset.requested',
      actorUserId: user.userId,
      targetType: 'user',
      targetId: user.userId,
      payload: {
        userId: user.userId,
        accountSecurityTokenId: tokenId,
        requestSource: 'self_service',
        requestedIp,
        expiresAt: expiresAt.toISOString(),
      },
      auditReason: `Password-reset link requested via /auth/forgot-password (userId=${user.userId}; tokenId=${tokenId}; expires ${expiresAt.toISOString()})`,
    });

    Sentry.addBreadcrumb({
      category: 'auth.credentials_password_reset',
      level: 'info',
      message: `auth.credentials_password_reset.requested userId=${user.userId} tokenId=${tokenId}`,
      data: { userId: user.userId, accountSecurityTokenId: tokenId },
    });

    logger.info('auth.credentials_password_reset.requested', {
      user_id: user.userId,
      account_security_token_id: tokenId,
    });

    return PASSWORD_RESET_CONSTANT_RESPONSE;
  } catch (err) {
    if (err instanceof PasswordResetUnavailableError) {
      return { ok: false, name: err.name, message: err.message };
    }
    // Unexpected error — constant response (never an oracle), flagged.
    Sentry.captureException(err, {
      tags: { area: 'auth.credentials_password_reset.request' },
    });
    return PASSWORD_RESET_CONSTANT_RESPONSE;
  }
}
