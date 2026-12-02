/**
 * apps/web/app/account/security/2fa/trusted-devices/[deviceId]/actions.ts
 *
 * S103 — request-phase Server Action for the per-device untrust email-confirm
 * flow. FIRST-CLASS member of the canonical S95 GET-confirm + POST-redeem
 * pattern at N=4 consumers (S95 unsubscribe + S97 force-reauth + S98 2FA
 * disable + S103 trusted-device untrust). Closes carry-92 PERMANENTLY.
 *
 * Defense layers (per S97 USER-SELF-SERVICE SECURITY-ACTION SURFACE CLASS):
 *   1. requireSignedInUser (S93 helper)
 *   2. Turnstile bot-protection
 *   3. Per-userId rate-limit (FOURTH consumer of S99 per-key)
 *   4. Email-confirm (the S95 GET-confirm + POST-redeem pattern)
 *   5. audit_log
 *
 * Token kind = 'trusted_device_untrust'. Plaintext is hashed at the helper
 * boundary + dropped; only the SHA-256 hex digest is persisted on the
 * account_security_tokens row.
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
import { findTrustedDeviceById, insertAccountSecurityToken } from '@client/db';

import {
  TrustedDeviceEmailSendFailedError,
  TrustedDeviceNotFoundError,
  TrustedDeviceRateLimitedError,
  TrustedDeviceTurnstileFailedError,
  TrustedDeviceTurnstileMissingError,
  type SerializedRequestDisableTrustedDeviceResult,
} from '../_lib/action-types';
import { makeActionErrorMapper } from '@/lib/action-errors';

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_ACTION = 'trusted_device_untrust_request';

export async function requestDisableTrustedDeviceAction(
  _prev: SerializedRequestDisableTrustedDeviceResult | undefined,
  formData: FormData
): Promise<SerializedRequestDisableTrustedDeviceResult> {
  try {
    const user = await requireSignedInUser('/account/security');

    const deviceIdRaw = formData.get('device_id');
    const deviceId = typeof deviceIdRaw === 'string' ? Number(deviceIdRaw) : NaN;
    if (!Number.isFinite(deviceId) || deviceId <= 0) {
      throw new TrustedDeviceNotFoundError();
    }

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

    // Pre-condition: the device must exist + belong to the requesting user.
    // We surface NotFound on mismatch (don't reveal cross-user device ids).
    const device = await findTrustedDeviceById(deviceId);
    if (!device || device.userId !== user.id) {
      throw new TrustedDeviceNotFoundError();
    }

    const now = new Date();
    const expiresAt = computeAccountSecurityTokenExpiry(now);
    const generated = generateAccountSecurityToken();

    const insertOutcome = await insertAccountSecurityToken({
      hash: generated.hash,
      userId: user.id,
      kind: 'trusted_device_untrust',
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
      kind: 'trusted_device_untrust',
      deviceId,
      deviceName: device.deviceName,
      confirmTokenPlaintext: generated.plaintext,
      expiresAt,
      requestedIp,
    });

    await auditLog({
      actionType: TRUSTED_DEVICE_AUDIT_ACTIONS.untrusted, // logical "requested-to-untrust"
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      payload: {
        userId: user.id,
        deviceId,
        accountSecurityTokenId: tokenId,
        requestedIp,
        expiresAt: expiresAt.toISOString(),
      },
      auditReason: `User ${user.email} requested untrust of device ${deviceId} (tokenId=${tokenId})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.trusted_device',
      level: 'info',
      message: `user.trusted_device.untrust_requested userId=${user.id} deviceId=${deviceId}`,
    });

    logger.info('user.trusted_device.untrust_requested', {
      user_id: user.id,
      device_id: deviceId,
      account_security_token_id: tokenId,
    });

    return { ok: true, kind: 'request_sent', expiresAt: expiresAt.toISOString() };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.trusted_device.untrust_request' } });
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
    Sentry.captureException(err, { tags: { area: 'trusted_device_turnstile_verify_fetch' } });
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
    TrustedDeviceNotFoundError,
    TrustedDeviceEmailSendFailedError,
  ],
  {
    name: 'TrustedDeviceUntrustRequestUnknownError',
    message: 'Could not start the trusted-device untrust request. Please try again.',
  }
);
