/**
 * apps/web/app/account/security/actions.ts
 *
 * P15-65f-user-facing-force-reauth / S97 — Request-phase Server Action for
 * the user-facing self-service force-reauthentication surface at
 * /account/security. Closes carry-68 (in tandem with the confirm action
 * at /account/security/confirm/actions.ts).
 *
 * Flow:
 *   1. requireSignedInUser (S93 helper) — user must be signed in.
 *   2. Turnstile verify — defense vs scripted enumeration.
 *   3. Per-userId rate-limit check — 5 requests / 24h (fail-open on
 *      Redis-dormant).
 *   4. Mint a CSPRNG token via @client/shared/crypto, INSERT the SHA-256
 *      hash via the schema-adjacent helper.
 *   5. Send confirmation email via Resend (synchronous; no orchestrator).
 *   6. Write audit_log row `user.session.force_reauth.requested` —
 *      defense-in-depth payload INCLUDES userId + userEmail + tokenId +
 *      truncatedIp + requestSource; EXCLUDES name + role + image +
 *      googleSsoId + emailVerified + the plaintext token.
 *   7. Sentry INFO breadcrumb (user-initiated security action).
 *   8. Return the discriminated success / error result.
 *
 * SECURITY POSTURE:
 *   The request action does NOT bump session_version_bumped_at — only the
 *   confirm action does. This is deliberate: a stolen-cookie attacker who
 *   triggers the request CANNOT silently invalidate the user's other
 *   sessions because they don't have inbox access to redeem the email.
 *   The email-confirm step is the load-bearing defense.
 *
 * Plaintext token leak surface (S95 codification):
 *   The plaintext flows through generateAccountSecurityToken result +
 *   into the email body via sendForceReauthConfirmEmail. NEVER persisted
 *   in audit_log / Sentry / logger / Resend tags. tokenId is the audit-
 *   trail proxy.
 */

'use server';

import { headers } from 'next/headers';
import * as Sentry from '@sentry/nextjs';

import { auditLog } from '@/lib/audit-log';
import { requireSignedInUser } from '@/lib/auth-helpers';
import { checkForceReauthRateLimit } from '@/lib/rate-limit/force-reauth-rate-limit';
import {
  computeAccountSecurityTokenExpiry,
  generateAccountSecurityToken,
  logger,
  truncateClientIp,
} from '@client/shared';
import { insertAccountSecurityToken } from '@client/db';

import {
  ForceReauthEmailSendFailedError,
  ForceReauthRateLimitedError,
  ForceReauthRequestPersistFailedError,
  TurnstileMissingTokenError,
  TurnstileVerificationFailedError,
  type SerializedRequestForceReauthResult,
} from './_lib/action-types';
import { sendForceReauthConfirmEmail } from './_lib/send-force-reauth-confirm-email';
import { makeActionErrorMapper } from '@/lib/action-errors';

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_ACTION = 'force_reauth_request';

export async function requestSelfServiceForceReauthAction(
  _prev: SerializedRequestForceReauthResult | undefined,
  formData: FormData
): Promise<SerializedRequestForceReauthResult> {
  try {
    const user = await requireSignedInUser('/account/security');

    // ---- Turnstile verify (defense vs scripted enumeration) ----
    const turnstileToken = formData.get('cf-turnstile-response');
    if (typeof turnstileToken !== 'string' || turnstileToken.trim().length === 0) {
      throw new TurnstileMissingTokenError();
    }

    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const requestedIp = truncateClientIp(xff);
    const remoteIpForVerify = xff?.split(',')[0]?.trim();

    await verifyTurnstileOrThrow(turnstileToken, remoteIpForVerify);

    // ---- Rate-limit (5 requests / 24h per userId; fail-open) ----
    const rateOutcome = await checkForceReauthRateLimit({ userId: user.id });
    if (!rateOutcome.ok && rateOutcome.kind === 'limited') {
      throw new ForceReauthRateLimitedError(rateOutcome.retryAfterSeconds);
    }

    // ---- Mint token + INSERT row ----
    const now = new Date();
    const expiresAt = computeAccountSecurityTokenExpiry(now);
    const generated = generateAccountSecurityToken();

    const insertOutcome = await insertAccountSecurityToken({
      hash: generated.hash,
      userId: user.id,
      kind: 'self_service_force_reauth',
      requestSource: 'self_service',
      requestedIp,
      issuedAt: now,
      expiresAt,
    });

    if (!insertOutcome.ok) {
      throw new ForceReauthRequestPersistFailedError(
        insertOutcome.error instanceof Error ? insertOutcome.error.message : undefined
      );
    }

    const tokenId = insertOutcome.id;

    // ---- Send confirmation email (plaintext token flows here only) ----
    try {
      await sendForceReauthConfirmEmail({
        userId: user.id,
        userEmail: user.email,
        userName: user.name,
        confirmTokenPlaintext: generated.plaintext,
        expiresAt,
        requestedIp,
      });
    } catch (err) {
      if (err instanceof ForceReauthEmailSendFailedError) {
        // Row was inserted but email failed — log + Sentry, but DON'T
        // delete the row. The token is unusable without the email link,
        // so it harmlessly expires after 1h. The user re-triggers and
        // hits a fresh token. (Background cleanup cron is carry-82-sibling
        // deferred to S98+.)
        Sentry.captureException(err, {
          tags: { area: 'user.session.force_reauth.email_send_failed' },
          extra: { userId: user.id, tokenId },
        });
        throw err;
      }
      throw err;
    }

    // ---- Audit row + observability ----
    await auditLog({
      actionType: 'user.session.force_reauth.requested',
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      payload: {
        userId: user.id,
        userEmail: user.email,
        accountSecurityTokenId: tokenId,
        requestSource: 'self_service',
        requestedIp,
        expiresAt: expiresAt.toISOString(),
      },
      auditReason: `User ${user.email} requested self-service force-reauth via /account/security (tokenId=${tokenId}; expires ${expiresAt.toISOString()})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.session.force_reauth',
      level: 'info',
      message: `user.session.force_reauth.requested userId=${user.id} tokenId=${tokenId}`,
      data: { userId: user.id, accountSecurityTokenId: tokenId, requestSource: 'self_service' },
    });

    logger.info('user.session.force_reauth.requested', {
      user_id: user.id,
      account_security_token_id: tokenId,
      request_source: 'self_service',
    });

    return {
      ok: true,
      kind: 'requested',
      userId: user.id,
      requestedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.session.force_reauth.request' },
    });
    return toActionError(err);
  }
}

async function verifyTurnstileOrThrow(token: string, remoteIp: string | undefined): Promise<void> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    // Dev / local — Turnstile not provisioned. The MIDDLEWARE config
    // already exposes the verify route at /api/turnstile/verify which
    // 500s in this case, but here we want the Server Action to short-
    // circuit gracefully with an explicit error rather than silently
    // skipping the bot check.
    throw new TurnstileVerificationFailedError(['secret-not-configured']);
  }
  const params = new URLSearchParams();
  params.set('secret', secret);
  params.set('response', token);
  if (remoteIp) params.set('remoteip', remoteIp);

  let body: { success: boolean; ['error-codes']?: string[]; action?: string };
  try {
    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    body = await res.json();
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'turnstile_verify_fetch' } });
    throw new TurnstileVerificationFailedError(['verify-fetch-failed']);
  }

  if (!body.success) {
    throw new TurnstileVerificationFailedError(body['error-codes'] ?? []);
  }

  // Optional action binding — Turnstile widgets in the form pass
  // `action: TURNSTILE_ACTION` so the verify response carries the same
  // value. If they don't match (e.g. a token minted for a different
  // form was replayed here), reject.
  if (body.action && body.action !== TURNSTILE_ACTION) {
    throw new TurnstileVerificationFailedError(['action-mismatch']);
  }
}

const toActionError = makeActionErrorMapper(
  [
    TurnstileMissingTokenError,
    TurnstileVerificationFailedError,
    ForceReauthRateLimitedError,
    ForceReauthRequestPersistFailedError,
    ForceReauthEmailSendFailedError,
  ],
  {
    name: 'ForceReauthRequestUnknownError',
    message:
      'Could not start the security request. Please try again, or contact support@example.com if the issue persists.',
  }
);
