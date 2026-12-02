/**
 * apps/web/app/api/auth/trusted-device-bypass/route.ts
 *
 * S103 — Node-runtime resolution route for the trusted-device middleware
 * bypass. Middleware (edge runtime) cannot import @client/db or call
 * Auth.js v5 unstable_update; this route handles both. Closes carry-92
 * PERMANENTLY (in tandem with the middleware extension + UX).
 *
 * Flow:
 *   1. Read the `portal_trusted_device` cookie value.
 *   2. Verify HMAC (defense-in-depth — middleware already did this; we
 *      re-verify in case the route is invoked directly).
 *   3. Hash the plaintext, look up the row via
 *      findActiveTrustedDeviceByTokenHash.
 *   4. Validate the row's user_id matches the session.user.id (LOAD-BEARING
 *      — codified S103 footgun TRUST-COOKIE CROSS-USER REPLAY).
 *   5. Validate not expired / soft-deleted (already in the helper's
 *      discriminated outcome).
 *   6. Touch last_used_at + audit `verified`.
 *   7. Call unstable_update to clear requires2faVerification.
 *   8. Set the `portal_trust_applied` short-lived marker cookie.
 *   9. Redirect to `next` (or `/`).
 *
 * On any failure: audit at the appropriate severity, clear the trust
 * cookie, redirect to /auth/2fa so the user enters the canonical verify
 * flow.
 *
 * Path: /api/auth/trusted-device-bypass — under /api/auth/ so the
 * middleware matcher (which excludes /api/auth/*) skips it. The Auth.js
 * catch-all at /api/auth/[...nextauth] would otherwise see this URL,
 * but Next.js routes more-specific paths to literal directories first.
 */

import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';

import { clearTwoFactorGate } from '@/lib/session-updates';
import { pendingSignInUserId } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import { safeRedirectPath } from '@/lib/safe-redirect-path';
import {
  TRUST_DEVICE_APPLIED_MARKER_COOKIE_NAME,
  verifyTrustDeviceCookieValue,
} from '@/lib/trust-device-cookie';
import {
  TRUSTED_DEVICE_AUDIT_ACTIONS,
  TRUSTED_DEVICE_COOKIE_NAME,
  hashTrustedDeviceToken,
  truncateClientIp,
} from '@client/shared';
import {
  findActiveTrustedDeviceByTokenHash,
  touchTrustedDeviceLastUsedAtByTokenHash,
} from '@client/db';

const TWO_FACTOR_VERIFY_PATH = '/auth/2fa';

function clearTrustCookie(response: NextResponse): NextResponse {
  response.cookies.set(TRUSTED_DEVICE_COOKIE_NAME, '', {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  });
  return response;
}

function fallbackTo2fa(req: NextRequest, callbackUrl: string): NextResponse {
  const url = new URL(TWO_FACTOR_VERIFY_PATH, req.url);
  if (callbackUrl !== '/') url.searchParams.set('callbackUrl', callbackUrl);
  const response = NextResponse.redirect(url);
  return clearTrustCookie(response);
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const nextParam = req.nextUrl.searchParams.get('next');
  const callbackUrl = safeRedirectPath(nextParam);

  const userId = await pendingSignInUserId();
  if (userId === null) {
    // No usable session — redirect to signin (matches middleware default-deny).
    return NextResponse.redirect(new URL('/auth/signin', req.url));
  }

  const rawCookie = req.cookies.get(TRUSTED_DEVICE_COOKIE_NAME)?.value;
  const verify = await verifyTrustDeviceCookieValue(rawCookie);
  if (!verify.ok) {
    await auditLog({
      actionType:
        verify.reason === 'invalid_hmac'
          ? TRUSTED_DEVICE_AUDIT_ACTIONS.hmac_invalid
          : TRUSTED_DEVICE_AUDIT_ACTIONS.cookie_replay_detected,
      actorUserId: userId,
      targetType: 'user',
      targetId: userId,
      payload: { userId, reason: verify.reason },
      auditReason: `Trusted-device cookie rejected (reason=${verify.reason})`,
    }).catch((err) => {
      Sentry.captureException(err, {
        tags: { area: 'trusted_device.bypass.audit_failed' },
      });
    });
    return fallbackTo2fa(req, callbackUrl);
  }

  const tokenHash = hashTrustedDeviceToken(verify.plaintext);
  const lookup = await findActiveTrustedDeviceByTokenHash(tokenHash);

  if (lookup.kind === 'not_found') {
    await auditLog({
      actionType: TRUSTED_DEVICE_AUDIT_ACTIONS.cookie_replay_detected,
      actorUserId: userId,
      targetType: 'user',
      targetId: userId,
      payload: { userId, reason: 'not_found' },
      auditReason: `Trusted-device cookie hash had no matching row`,
    }).catch((err) => Sentry.captureException(err));
    Sentry.captureMessage('trusted_device.cookie_not_found', {
      level: 'warning',
      tags: { area: 'trusted_device.bypass' },
      extra: { userId },
    });
    return fallbackTo2fa(req, callbackUrl);
  }

  if (lookup.kind === 'soft_deleted' || lookup.kind === 'expired') {
    await auditLog({
      actionType: TRUSTED_DEVICE_AUDIT_ACTIONS.cookie_replay_detected,
      actorUserId: userId,
      targetType: 'user',
      targetId: userId,
      payload: { userId, deviceId: lookup.device.id, reason: lookup.kind },
      auditReason: `Trusted-device cookie matched ${lookup.kind} row (deviceId=${lookup.device.id})`,
    }).catch((err) => Sentry.captureException(err));
    return fallbackTo2fa(req, callbackUrl);
  }

  // Cross-user replay guard (LOAD-BEARING per S103 codification).
  if (lookup.device.userId !== userId) {
    await auditLog({
      actionType: TRUSTED_DEVICE_AUDIT_ACTIONS.cookie_cross_user_replay_detected,
      actorUserId: userId,
      targetType: 'user',
      targetId: userId,
      payload: {
        userId,
        rowUserId: lookup.device.userId,
        deviceId: lookup.device.id,
      },
      auditReason: `Trusted-device cookie cross-user replay (signinUserId=${userId} rowUserId=${lookup.device.userId})`,
    }).catch((err) => Sentry.captureException(err));
    Sentry.captureMessage('trusted_device.cookie_cross_user_replay_detected', {
      level: 'error',
      tags: { area: 'trusted_device.bypass' },
      extra: { userId, rowUserId: lookup.device.userId },
    });
    return fallbackTo2fa(req, callbackUrl);
  }

  // Verified — touch last_used_at.
  const now = new Date();
  await touchTrustedDeviceLastUsedAtByTokenHash(tokenHash, now).catch((err) => {
    // Non-fatal — informational column only.
    Sentry.captureException(err, {
      tags: { area: 'trusted_device.touch_last_used_at_failed' },
      extra: { userId, deviceId: lookup.device.id },
    });
  });

  await auditLog({
    actionType: TRUSTED_DEVICE_AUDIT_ACTIONS.verified,
    actorUserId: userId,
    targetType: 'user',
    targetId: userId,
    payload: {
      userId,
      deviceId: lookup.device.id,
      truncatedIp: truncateClientIp(req.headers.get('x-forwarded-for')),
    },
    auditReason: `Trusted-device cookie verified; bypassing 2FA for user=${userId} device=${lookup.device.id}`,
  }).catch((err) => Sentry.captureException(err));

  // Clear the requires2faVerification flag.
  try {
    await clearTwoFactorGate();
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'trusted_device.unstable_update_failed' },
      extra: { userId, deviceId: lookup.device.id },
    });
    return fallbackTo2fa(req, callbackUrl);
  }

  // Set the short-lived marker + redirect.
  const target = new URL(callbackUrl, req.url);
  const response = NextResponse.redirect(target);
  response.cookies.set(TRUST_DEVICE_APPLIED_MARKER_COOKIE_NAME, '1', {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    // No maxAge → session cookie. Cleared on browser close.
  });
  return response;
}
