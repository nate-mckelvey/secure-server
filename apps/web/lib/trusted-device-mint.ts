/**
 * apps/web/lib/trusted-device-mint.ts
 *
 * S103 — Mint a trusted-device cookie + DB row at sign-in verify success.
 * Called from BOTH the TOTP + recovery-code branches of
 * verifyTwoFactorAtSignInAction AND from verifyWebauthnAtSignInAction
 * (S102 sign-in flow). Closes carry-92 PERMANENTLY (in tandem with the
 * schema + middleware bypass + UX).
 *
 * Flow:
 *   1. Count active trusted devices for the user. Reject if cap reached
 *      (Q3 sign-off; MAX_ACTIVE_TRUSTED_DEVICES_PER_USER=10).
 *   2. Generate CSPRNG token via @client/shared.generateTrustedDeviceToken.
 *   3. Parse user-agent via @client/shared.parseUserAgentLabel.
 *   4. Truncate IP via @client/shared.truncateClientIp.
 *   5. INSERT row via insertTrustedDevice (factory.insertOne).
 *   6. audit_log the `trusted` action.
 *   7. Return the signed cookie value + Max-Age for the caller to set
 *      on the response.
 *
 * The action layer (verify-at-signin) sets the cookie via cookies()
 * after this helper returns. We don't set it here so callers control
 * the response (Server Actions write cookies via cookies() in their
 * own scope).
 *
 * Plaintext lives ONLY in:
 *   - The hashed token row (via crypto.hashToken)
 *   - The cookie value (via signTrustDeviceCookieValue)
 * Never in audit_log / Sentry / logger / Resend tags (S95 codification).
 *
 * NO 'server-only' import — same posture as @client/shared (S63 codification).
 */

import {
  TRUSTED_DEVICE_AUDIT_ACTIONS,
  MAX_ACTIVE_TRUSTED_DEVICES_PER_USER,
  TrustedDeviceMaxActiveError,
  computeTrustedDeviceExpiry,
  generateTrustedDeviceToken,
  parseUserAgentLabel,
  truncateClientIp,
  type TrustedDeviceMintFactor,
} from '@client/shared';
import { countActiveTrustedDevicesByUserId, insertTrustedDevice } from '@client/db';
import * as Sentry from '@sentry/nextjs';

import { auditLog } from './audit-log';
import {
  TRUST_DEVICE_COOKIE_MAX_AGE_SECONDS,
  signTrustDeviceCookieValue,
} from './trust-device-cookie';

export interface MintTrustedDeviceForUserOptions {
  userId: number;
  factor: TrustedDeviceMintFactor;
  /** Headers from the request — used to derive user-agent + IP. */
  userAgent: string | null | undefined;
  xForwardedFor: string | null | undefined;
  /** Optional user-supplied device name. Falls back to the user-agent label. */
  deviceName?: string;
  /** Moment of mint. Defaults to a fresh `new Date()`. */
  trustedAt?: Date;
}

export type MintTrustedDeviceForUserResult =
  | {
      ok: true;
      cookieValue: string;
      cookieMaxAgeSeconds: number;
      deviceId: number;
      expiresAt: Date;
    }
  | { ok: false; kind: 'max_active'; maxAllowed: number }
  | { ok: false; kind: 'persist_failed'; error: unknown }
  | { ok: false; kind: 'cookie_sign_failed'; error: unknown };

export async function mintTrustedDeviceForUser(
  opts: MintTrustedDeviceForUserOptions
): Promise<MintTrustedDeviceForUserResult> {
  // 1. Cap check.
  const activeCount = await countActiveTrustedDevicesByUserId(opts.userId);
  if (activeCount >= MAX_ACTIVE_TRUSTED_DEVICES_PER_USER) {
    return {
      ok: false,
      kind: 'max_active',
      maxAllowed: MAX_ACTIVE_TRUSTED_DEVICES_PER_USER,
    };
  }

  // 2. CSPRNG token mint.
  const { plaintext, hash } = generateTrustedDeviceToken();

  // 3. Derived audit data.
  const userAgentLabel = parseUserAgentLabel(opts.userAgent ?? null);
  const truncatedIp = truncateClientIp(opts.xForwardedFor ?? null);
  const deviceName = opts.deviceName?.trim() || userAgentLabel;
  const trustedAt = opts.trustedAt ?? new Date();
  const expiresAt = computeTrustedDeviceExpiry(trustedAt);

  // 4. INSERT row.
  const insertResult = await insertTrustedDevice({
    userId: opts.userId,
    tokenHash: hash,
    deviceName,
    userAgentLabel,
    truncatedIp,
    trustedAt,
    expiresAt,
  });

  if (!insertResult.ok) {
    return { ok: false, kind: 'persist_failed', error: insertResult.error };
  }

  // 5. Sign the cookie value.
  let cookieValue: string;
  try {
    cookieValue = await signTrustDeviceCookieValue(plaintext);
  } catch (err) {
    return { ok: false, kind: 'cookie_sign_failed', error: err };
  }

  // 6. Audit. Plaintext token + hash NEVER in payload.
  await auditLog({
    actionType: TRUSTED_DEVICE_AUDIT_ACTIONS.trusted,
    actorUserId: opts.userId,
    targetType: 'user',
    targetId: opts.userId,
    payload: {
      userId: opts.userId,
      deviceId: insertResult.id,
      factor: opts.factor,
      deviceName,
      userAgentLabel,
      truncatedIp,
      expiresAt: expiresAt.toISOString(),
    },
    auditReason: `User ${opts.userId} trusted device "${deviceName}" via ${opts.factor} (deviceId=${insertResult.id}; expires=${expiresAt.toISOString()})`,
  }).catch((err) => {
    // Non-fatal — the trust row + cookie are already in place.
    Sentry.captureException(err, {
      tags: { area: 'trusted_device.audit_log_failed' },
      extra: { userId: opts.userId, deviceId: insertResult.id },
    });
  });

  return {
    ok: true,
    cookieValue,
    cookieMaxAgeSeconds: TRUST_DEVICE_COOKIE_MAX_AGE_SECONDS,
    deviceId: insertResult.id,
    expiresAt,
  };
}

export { TrustedDeviceMaxActiveError };
