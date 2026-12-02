/**
 * apps/web/app/account/security/2fa/email-otp/disable/actions.ts
 *
 * S113 — request-phase Server Action for the disable-email-OTP email-confirm
 * flow. Closes carry-NEW-S112-email-otp-disable-surface. Clones the S98
 * TOTP disable request action shape with email-OTP-specific Turnstile action
 * label + audit_log action + rate-limit surface.
 *
 * Pre-condition: user must be email-OTP-enrolled. The action rejects when
 * users.twoFactorEnabledAt IS NULL (not enrolled at all). For users with a
 * DIFFERENT 2FA mechanism active (TOTP / WebAuthn / Push), the index page
 * already hides the disable-email-OTP CTA; this action layer accepts those
 * users anyway (defense-in-depth — disable on a non-enrolled mechanism is a
 * no-op cascade).
 *
 * The S97 force-reauth rate-limit primitive is reused (5/24h per userId) —
 * mirrors the TOTP disable surface's reuse pattern. Both surfaces are user-
 * self-service security actions issuing account_security_tokens rows.
 */

'use server';

import { headers } from 'next/headers';
import * as Sentry from '@sentry/nextjs';

import { auditLog } from '@/lib/audit-log';
import { requireSignedInUser } from '@/lib/auth-helpers';
import { checkForceReauthRateLimit } from '@/lib/rate-limit/force-reauth-rate-limit';
import {
  EMAIL_OTP_AUDIT_ACTIONS,
  computeAccountSecurityTokenExpiry,
  generateAccountSecurityToken,
  logger,
  truncateClientIp,
} from '@client/shared';
import { db, eq, insertAccountSecurityToken, users } from '@client/db';

import {
  EmailOtpDisableEmailSendFailedError,
  EmailOtpDisableNotEnrolledError,
  EmailOtpRateLimitedError,
  EmailOtpTurnstileMissingTokenError,
  EmailOtpTurnstileVerificationFailedError,
  type SerializedDisableEmailOtpRequestResult,
} from '../_lib/action-types';
import { sendEmailOtpDisableConfirmEmail } from './_lib/send-email-otp-disable-confirm-email';
import { makeActionErrorMapper } from '@/lib/action-errors';

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_ACTION = 'email_otp_disable_request';

export async function requestDisableEmailOtpAction(
  _prev: SerializedDisableEmailOtpRequestResult | undefined,
  formData: FormData
): Promise<SerializedDisableEmailOtpRequestResult> {
  try {
    const user = await requireSignedInUser('/account/security/2fa/email-otp/disable');

    const turnstileToken = formData.get('cf-turnstile-response');
    if (typeof turnstileToken !== 'string' || turnstileToken.trim().length === 0) {
      throw new EmailOtpTurnstileMissingTokenError();
    }
    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const requestedIp = truncateClientIp(xff);
    const remoteIp = xff?.split(',')[0]?.trim();
    await verifyTurnstileOrThrow(turnstileToken, remoteIp);

    // Pre-condition: user must have 2FA enabled at all.
    const userRows = await db
      .select({ twoFactorEnabledAt: users.twoFactorEnabledAt })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);
    if (!userRows[0]?.twoFactorEnabledAt) {
      throw new EmailOtpDisableNotEnrolledError();
    }

    // Reuse the S97 force-reauth rate-limit primitive (5/24h per userId).
    // Same shape as the S98 TOTP disable surface.
    const rateOutcome = await checkForceReauthRateLimit({ userId: user.id });
    if (!rateOutcome.ok && rateOutcome.kind === 'limited') {
      throw new EmailOtpRateLimitedError(rateOutcome.retryAfterSeconds);
    }

    const now = new Date();
    const expiresAt = computeAccountSecurityTokenExpiry(now);
    const generated = generateAccountSecurityToken();

    const insertOutcome = await insertAccountSecurityToken({
      hash: generated.hash,
      userId: user.id,
      kind: 'email_otp_disable',
      requestSource: 'self_service',
      requestedIp,
      issuedAt: now,
      expiresAt,
    });
    if (!insertOutcome.ok) {
      throw new EmailOtpDisableEmailSendFailedError(
        insertOutcome.error instanceof Error ? insertOutcome.error.message : undefined
      );
    }
    const tokenId = insertOutcome.id;

    await sendEmailOtpDisableConfirmEmail({
      userId: user.id,
      userEmail: user.email,
      userName: user.name,
      confirmTokenPlaintext: generated.plaintext,
      expiresAt,
      requestedIp,
    });

    await auditLog({
      actionType: EMAIL_OTP_AUDIT_ACTIONS.disable_requested,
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
      auditReason: `User ${user.email} requested email-OTP disable (tokenId=${tokenId})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.two_factor_email_otp',
      level: 'info',
      message: `user.two_factor.email_otp.disable_requested userId=${user.id} tokenId=${tokenId}`,
    });

    logger.info('user.two_factor.email_otp.disable_requested', {
      user_id: user.id,
      account_security_token_id: tokenId,
    });

    return { ok: true, kind: 'disable_requested', expiresAt: expiresAt.toISOString() };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor_email_otp.disable_request' } });
    return toError(err);
  }
}

async function verifyTurnstileOrThrow(token: string, remoteIp: string | undefined): Promise<void> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) throw new EmailOtpTurnstileVerificationFailedError(['secret-not-configured']);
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
    Sentry.captureException(err, { tags: { area: 'email_otp_turnstile_verify_fetch' } });
    throw new EmailOtpTurnstileVerificationFailedError(['verify-fetch-failed']);
  }
  if (!body.success) {
    throw new EmailOtpTurnstileVerificationFailedError(body['error-codes'] ?? []);
  }
  if (body.action && body.action !== TURNSTILE_ACTION) {
    throw new EmailOtpTurnstileVerificationFailedError(['action-mismatch']);
  }
}

const toError = makeActionErrorMapper(
  [
    EmailOtpTurnstileMissingTokenError,
    EmailOtpTurnstileVerificationFailedError,
    EmailOtpRateLimitedError,
    EmailOtpDisableNotEnrolledError,
    EmailOtpDisableEmailSendFailedError,
  ],
  {
    name: 'EmailOtpDisableRequestUnknownError',
    message: 'Could not start the disable-email-OTP request. Please try again.',
  }
);
