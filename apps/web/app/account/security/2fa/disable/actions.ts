/**
 * apps/web/app/account/security/2fa/disable/actions.ts
 *
 * S98 — request-phase Server Action for the disable-2FA email-confirm
 * flow. Clones the S97 force-reauth request action shape — Turnstile +
 * rate-limit + mint token (kind='two_factor_disable') + send email +
 * audit row.
 */

'use server';

import { headers } from 'next/headers';
import * as Sentry from '@sentry/nextjs';

import { auditLog } from '@/lib/audit-log';
import { requireSignedInUser } from '@/lib/auth-helpers';
import { checkForceReauthRateLimit } from '@/lib/rate-limit/force-reauth-rate-limit';
import { sendDisableConfirmEmail } from './_lib/send-disable-confirm-email';
import {
  TWO_FACTOR_AUDIT_ACTIONS,
  computeAccountSecurityTokenExpiry,
  generateAccountSecurityToken,
  logger,
  truncateClientIp,
} from '@client/shared';
import { insertAccountSecurityToken, loadActiveUser2faSecretByUserId } from '@client/db';

import {
  TurnstileMissingTokenError,
  TurnstileVerificationFailedError,
  TwoFactorDisableEmailSendFailedError,
  TwoFactorNotEnrolledError,
  TwoFactorRateLimitedError,
  type SerializedDisableTwoFactorRequestResult,
} from '../_lib/action-types';
import { makeActionErrorMapper } from '@/lib/action-errors';

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_ACTION = 'totp_disable_request';

export async function requestDisableTwoFactorAction(
  _prev: SerializedDisableTwoFactorRequestResult | undefined,
  formData: FormData
): Promise<SerializedDisableTwoFactorRequestResult> {
  try {
    const user = await requireSignedInUser('/account/security');

    const turnstileToken = formData.get('cf-turnstile-response');
    if (typeof turnstileToken !== 'string' || turnstileToken.trim().length === 0) {
      throw new TurnstileMissingTokenError();
    }
    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const requestedIp = truncateClientIp(xff);
    const remoteIp = xff?.split(',')[0]?.trim();
    await verifyTurnstileOrThrow(turnstileToken, remoteIp);

    // Pre-condition: must be enrolled.
    const existing = await loadActiveUser2faSecretByUserId(user.id);
    if (existing.status !== 'active') {
      throw new TwoFactorNotEnrolledError();
    }

    // Share the S97 rate-limit primitive (5/24h per userId) — both
    // surfaces are user-self-service security actions issuing
    // account_security_tokens.
    const rateOutcome = await checkForceReauthRateLimit({ userId: user.id });
    if (!rateOutcome.ok && rateOutcome.kind === 'limited') {
      throw new TwoFactorRateLimitedError(rateOutcome.retryAfterSeconds);
    }

    const now = new Date();
    const expiresAt = computeAccountSecurityTokenExpiry(now);
    const generated = generateAccountSecurityToken();

    const insertOutcome = await insertAccountSecurityToken({
      hash: generated.hash,
      userId: user.id,
      kind: 'two_factor_disable',
      requestSource: 'self_service',
      requestedIp,
      issuedAt: now,
      expiresAt,
    });
    if (!insertOutcome.ok) {
      throw new TwoFactorDisableEmailSendFailedError(
        insertOutcome.error instanceof Error ? insertOutcome.error.message : undefined
      );
    }
    const tokenId = insertOutcome.id;

    await sendDisableConfirmEmail({
      userId: user.id,
      userEmail: user.email,
      userName: user.name,
      confirmTokenPlaintext: generated.plaintext,
      expiresAt,
      requestedIp,
    });

    await auditLog({
      actionType: TWO_FACTOR_AUDIT_ACTIONS.disable_requested,
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      payload: {
        userId: user.id,
        userEmail: user.email,
        accountSecurityTokenId: tokenId,
        requestedIp,
        expiresAt: expiresAt.toISOString(),
      },
      auditReason: `User ${user.email} requested 2FA disable (tokenId=${tokenId})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.two_factor',
      level: 'info',
      message: `user.two_factor.disable_requested userId=${user.id} tokenId=${tokenId}`,
    });

    logger.info('user.two_factor.disable_requested', {
      user_id: user.id,
      account_security_token_id: tokenId,
    });

    return { ok: true, kind: 'disable_requested', expiresAt: expiresAt.toISOString() };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor.disable_request' } });
    return toError(err);
  }
}

async function verifyTurnstileOrThrow(token: string, remoteIp: string | undefined): Promise<void> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) throw new TurnstileVerificationFailedError(['secret-not-configured']);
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
  if (body.action && body.action !== TURNSTILE_ACTION) {
    throw new TurnstileVerificationFailedError(['action-mismatch']);
  }
}

const toError = makeActionErrorMapper(
  [
    TurnstileMissingTokenError,
    TurnstileVerificationFailedError,
    TwoFactorRateLimitedError,
    TwoFactorNotEnrolledError,
    TwoFactorDisableEmailSendFailedError,
  ],
  {
    name: 'TwoFactorDisableRequestUnknownError',
    message: 'Could not start the disable-2FA request. Please try again.',
  }
);
