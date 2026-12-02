/**
 * apps/web/app/account/security/2fa/trusted-devices/untrust-all/actions.ts
 *
 * S103 — request-phase Server Action for the untrust-all (panic) flow.
 * Mints a token kind='trusted_device_untrust_all' + sends email +
 * audit row. Confirm phase at ../confirm/actions.ts will hard-delete
 * ALL rows + bump session_version_bumped_at + clear the cookie on the
 * confirming device.
 */

'use server';

import { headers } from 'next/headers';
import * as Sentry from '@sentry/nextjs';

import { auditLog } from '@/lib/audit-log';
import { requireSignedInUser } from '@/lib/auth-helpers';
import { checkTrustedDeviceUntrustRequestRateLimit } from '@/lib/rate-limit/trusted-device-rate-limit';
import { sendUntrustConfirmEmail } from '../_lib/send-untrust-confirm-email';
import {
  TRUSTED_DEVICE_AUDIT_ACTIONS,
  computeAccountSecurityTokenExpiry,
  generateAccountSecurityToken,
  logger,
  truncateClientIp,
} from '@client/shared';
import { insertAccountSecurityToken } from '@client/db';

import {
  TrustedDeviceEmailSendFailedError,
  TrustedDeviceRateLimitedError,
  TrustedDeviceTurnstileFailedError,
  TrustedDeviceTurnstileMissingError,
  type SerializedRequestDisableTrustedDeviceResult,
} from '../_lib/action-types';
import { makeActionErrorMapper } from '@/lib/action-errors';

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_ACTION = 'trusted_device_untrust_all_request';

export async function requestDisableAllTrustedDevicesAction(
  _prev: SerializedRequestDisableTrustedDeviceResult | undefined,
  formData: FormData
): Promise<SerializedRequestDisableTrustedDeviceResult> {
  try {
    const user = await requireSignedInUser('/account/security');

    const turnstileToken = formData.get('cf-turnstile-response');
    if (typeof turnstileToken !== 'string' || turnstileToken.trim().length === 0) {
      throw new TrustedDeviceTurnstileMissingError();
    }
    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const requestedIp = truncateClientIp(xff);
    const remoteIp = xff?.split(',')[0]?.trim();
    await verifyTurnstileOrThrow(turnstileToken, remoteIp);

    const rateOutcome = await checkTrustedDeviceUntrustRequestRateLimit({ userId: user.id });
    if (!rateOutcome.ok && rateOutcome.kind === 'limited') {
      throw new TrustedDeviceRateLimitedError(rateOutcome.retryAfterSeconds);
    }

    const now = new Date();
    const expiresAt = computeAccountSecurityTokenExpiry(now);
    const generated = generateAccountSecurityToken();

    const insertOutcome = await insertAccountSecurityToken({
      hash: generated.hash,
      userId: user.id,
      kind: 'trusted_device_untrust_all',
      requestSource: 'self_service',
      requestedIp,
      issuedAt: now,
      expiresAt,
    });
    if (!insertOutcome.ok) {
      throw new TrustedDeviceEmailSendFailedError(
        insertOutcome.error instanceof Error ? insertOutcome.error.message : undefined
      );
    }
    const tokenId = insertOutcome.id;

    await sendUntrustConfirmEmail({
      userId: user.id,
      userEmail: user.email,
      userName: user.name,
      kind: 'trusted_device_untrust_all',
      confirmTokenPlaintext: generated.plaintext,
      expiresAt,
      requestedIp,
    });

    await auditLog({
      actionType: TRUSTED_DEVICE_AUDIT_ACTIONS.untrust_all_completed, // logical "requested-untrust-all"
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      payload: {
        userId: user.id,
        accountSecurityTokenId: tokenId,
        requestedIp,
        expiresAt: expiresAt.toISOString(),
      },
      auditReason: `User ${user.email} requested untrust-ALL trusted devices (tokenId=${tokenId})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.trusted_device',
      level: 'info',
      message: `user.trusted_device.untrust_all_requested userId=${user.id}`,
    });

    logger.info('user.trusted_device.untrust_all_requested', {
      user_id: user.id,
      account_security_token_id: tokenId,
    });

    return { ok: true, kind: 'request_sent', expiresAt: expiresAt.toISOString() };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.trusted_device.untrust_all_request' } });
    return toError(err);
  }
}

async function verifyTurnstileOrThrow(token: string, remoteIp: string | undefined): Promise<void> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) throw new TrustedDeviceTurnstileFailedError(['secret-not-configured']);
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
    Sentry.captureException(err, { tags: { area: 'trusted_device_untrust_all_turnstile_fetch' } });
    throw new TrustedDeviceTurnstileFailedError(['verify-fetch-failed']);
  }
  if (!body.success) {
    throw new TrustedDeviceTurnstileFailedError(body['error-codes'] ?? []);
  }
  if (body.action && body.action !== TURNSTILE_ACTION) {
    throw new TrustedDeviceTurnstileFailedError(['action-mismatch']);
  }
}

const toError = makeActionErrorMapper(
  [
    TrustedDeviceTurnstileMissingError,
    TrustedDeviceTurnstileFailedError,
    TrustedDeviceRateLimitedError,
    TrustedDeviceEmailSendFailedError,
  ],
  {
    name: 'TrustedDeviceUntrustAllRequestUnknownError',
    message: 'Could not start the untrust-all request. Please try again.',
  }
);
