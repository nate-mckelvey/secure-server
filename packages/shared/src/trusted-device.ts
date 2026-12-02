/**
 * packages/shared/src/trusted-device.ts
 *
 * S103 — Trusted-device primitives for the user-facing 30-day trust-this-
 * device 2FA-friction-reduction surface. THIRD member of the S98 2FA
 * enrollment class (rule-of-three CONFIRMED at N=3 after TOTP S98 +
 * WebAuthn S102 + Trusted-device S103). Class abstraction codified as
 * canonical; future class members (SMS, push notifications) inherit this
 * shape verbatim.
 *
 * Trust model — the trusted-device cookie is exactly as strong as the 2FA
 * factor that minted it. A user successfully completes a 2FA verify
 * (TOTP / WebAuthn / recovery code), opts in via a sign-in-form checkbox,
 * and gets a 30-day HTTP-only signed cookie. Subsequent sign-ins from
 * that device bypass the 2FA prompt for the cookie's lifetime. The
 * canonical security boundary stays at the verify-time 2FA gate — the
 * cookie just remembers a prior successful pass.
 *
 * Storage shape (S103 codification — locked in by the Wave-2 helper test):
 *   token_hash         → VARCHAR(64), SHA-256 hex digest of plaintext (column UNIQUE)
 *   device_name        → VARCHAR(100), user-supplied label (e.g. "Work laptop")
 *   user_agent_label   → VARCHAR(100), deterministic short browser/OS label
 *                          (e.g. "Chrome on macOS"; parsed via parseUserAgentLabel)
 *   truncated_ip       → VARCHAR(45) NULL, IPv4 /16 or IPv6 /48 (S95 truncation)
 *   trusted_at         → DATETIME(3) NOT NULL, issuance moment
 *   last_used_at       → DATETIME(3) NULL, ratcheted on each cookie-presented request
 *   expires_at         → DATETIME(3) NOT NULL, issuedAt + TTL_DAYS
 *   disabled_at        → DATETIME(3) NULL, soft-delete marker
 *
 * Cookie shape (Q2 sign-off — SameSite=lax):
 *   portal_trusted_device=<plaintext_token>.<hmac_sig>; HttpOnly; Secure;
 *   SameSite=Lax; Path=/; Max-Age=2592000 (30d)
 *   The HMAC sig is a defense-in-depth pre-check at the edge runtime —
 *   the AUTHORIZATION gate is the DB lookup of hashTrustedDeviceToken(token).
 *   Codified S103 footgun: DO NOT trust the cookie at the cookie layer.
 *
 * Token-lifecycle delegation (N=4 consumer of S97 crypto primitives — extends
 * the S95 + S97 + S77 rule-of-three to N=4; byte-for-byte parity locked in
 * by the Wave-1 test):
 *   generateTrustedDeviceToken    → crypto.generateToken (32 bytes default)
 *   hashTrustedDeviceToken        → crypto.hashToken (SHA-256 hex)
 *   computeTrustedDeviceExpiry    → crypto.computeTokenExpiry (TTL_DAYS / 24h)
 *
 * Rate-limit (FOURTH consumer of S99 per-key — N=4 deepens the
 * rule-of-three canon confirmed at S102):
 *   TRUSTED_DEVICE_UNTRUST_REQUEST_MAX_PER_HOUR = 5 (matches S97 force-reauth
 *   request cadence — untrust-device is a security-action surface).
 *
 * Cap (Q3 sign-off):
 *   MAX_ACTIVE_TRUSTED_DEVICES_PER_USER = 10 (typical user has 2-3 devices;
 *   cap leaves room for travel + replacement cycles).
 *
 * NO 'server-only' IMPORT (S63 codification) — parseUserAgentLabel may be
 * imported by worker / scheduler audit-log assembly in the future.
 */

import {
  buildTokenLink,
  computeTokenExpiry,
  generateToken,
  hashToken,
  type GeneratedToken,
} from './crypto';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Q1 sign-off — 30 days. Balances GitHub / Google industry norm (30-60d).
 * Lower bound 7d would be over-strict; upper bound 90d would lengthen
 * the lost-device window. */
export const TRUSTED_DEVICE_DEFAULT_TTL_DAYS = 30;

/** Q3 sign-off — 10 active trusted devices per user. Typical user has
 * 2-3; cap leaves room for travel laptops + replacement cycles. */
export const MAX_ACTIVE_TRUSTED_DEVICES_PER_USER = 10;

/** Cookie name. DO NOT change once set (S103 footgun) — changing
 * invalidates all minted cookies on prod. */
export const TRUSTED_DEVICE_COOKIE_NAME = 'portal_trusted_device';

/** Cookie SameSite (Q2 sign-off). 'lax' survives cross-site nav from
 * email/SMS links; 'strict' would drop those + harm UX without
 * meaningfully improving security (HMAC + DB lookup are the real gates). */
export const TRUSTED_DEVICE_COOKIE_SAME_SITE = 'lax' as const;

/** Rate-limit budget for the untrust-device REQUEST action. Matches S97
 * force-reauth request cadence (security-action surface). FOURTH consumer
 * of S99 per-key primitive. */
export const TRUSTED_DEVICE_UNTRUST_REQUEST_MAX_PER_HOUR = 5;
export const TRUSTED_DEVICE_UNTRUST_REQUEST_WINDOW_SECONDS = 60 * 60;

/** Base URL for the per-device untrust confirm page. Override via
 * TRUSTED_DEVICE_UNTRUST_CONFIRM_BASE_URL env var for local dev. */
export const TRUSTED_DEVICE_UNTRUST_CONFIRM_BASE_URL_DEFAULT =
  'https://portal.example.com/account/security/2fa/trusted-devices';

// ---------------------------------------------------------------------------
// Audit-action namespace
// ---------------------------------------------------------------------------

/** Reserved audit-log action names. Codified per-class:
 *   - trusted              — user opted in at sign-in verify; DB row INSERTed
 *   - verified             — cookie presented at middleware; DB lookup matched
 *   - last_used_at_ratcheted — last_used_at column bumped on a verified hit
 *   - untrusted            — single row soft-deleted via email-confirm
 *   - untrust_all_completed — all rows hard-deleted via panic-button email-confirm
 *   - admin_force_untrusted — admin force-disable 2FA cascade deleted rows
 *   - gdpr_purged          — GDPR cascade hard-delete
 *   - cookie_replay_detected — LOAD-BEARING — cookie hash matches a soft-deleted
 *                              OR expired row; rejected at middleware bypass
 *                              + Sentry FATAL + audit row
 *   - cookie_cross_user_replay_detected — cookie hash maps to user_id ≠ JWT.sub;
 *                              codified S103 footgun (dodged via user_id match
 *                              in the bypass route)
 *   - hmac_invalid          — HMAC pre-check failed at the edge; cookie may have
 *                              been forged OR AUTH_SECRET rotated.
 */
export const TRUSTED_DEVICE_AUDIT_ACTIONS = {
  trusted: 'user.trusted_device.trusted',
  verified: 'user.trusted_device.verified',
  last_used_at_ratcheted: 'user.trusted_device.last_used_at_ratcheted',
  untrusted: 'user.trusted_device.untrusted',
  untrust_all_completed: 'user.trusted_device.untrust_all_completed',
  admin_force_untrusted: 'user.trusted_device.admin_force_untrusted',
  gdpr_purged: 'user.trusted_device.gdpr_purged',
  cookie_replay_detected: 'user.trusted_device.cookie_replay_detected',
  cookie_cross_user_replay_detected: 'user.trusted_device.cookie_cross_user_replay_detected',
  hmac_invalid: 'user.trusted_device.hmac_invalid',
} as const;

// ---------------------------------------------------------------------------
// Request-source enum (8th regulated regime)
// ---------------------------------------------------------------------------

/** Request-source enum for the trusted-device untrust email-confirm flows.
 * 8th regulated regime; cross-enum REJECT guard in Wave 4 test asserts
 * disjointness with S88/S89/S93/S94/S100 admin enums + documents OVERLAP
 * with S97/S98/S102 user-facing enums on 'self_service'. */
export const TRUSTED_DEVICE_REQUEST_SOURCES = ['self_service'] as const;
export type TrustedDeviceRequestSource = (typeof TRUSTED_DEVICE_REQUEST_SOURCES)[number];

/** Token kinds added to the account_security_tokens.kind ENUM at S103
 * migration 0031. MUST stay in sync with the SQL ENUM. */
export const TRUSTED_DEVICE_TOKEN_KINDS = [
  'trusted_device_untrust',
  'trusted_device_untrust_all',
] as const;
export type TrustedDeviceTokenKind = (typeof TRUSTED_DEVICE_TOKEN_KINDS)[number];

/** Factor used to mint the trusted-device row at sign-in verify. Captured
 * for audit purposes — codifies "the trust is exactly as strong as the
 * factor that minted it" so future forensic queries can identify
 * trust-rows backed by recovery-codes OR email-OTP (the weakest factors;
 * email-OTP added at S112 with the 5th class member). Admins under strict
 * policy may choose to disregard trust rows backed by these factors. */
export const TRUSTED_DEVICE_MINT_FACTORS = [
  'totp',
  'webauthn',
  'recovery_code',
  'email_otp',
] as const;
export type TrustedDeviceMintFactor = (typeof TRUSTED_DEVICE_MINT_FACTORS)[number];

// ---------------------------------------------------------------------------
// Typed errors
// ---------------------------------------------------------------------------

export class TrustedDeviceMaxActiveError extends Error {
  override readonly name = 'TrustedDeviceMaxActiveError';
  constructor(public readonly maxAllowed: number) {
    super(
      `Max active trusted devices reached (${maxAllowed}). ` +
        `Remove an existing trusted device before trusting another.`
    );
  }
}

export class TrustedDeviceCookieReplayError extends Error {
  override readonly name = 'TrustedDeviceCookieReplayError';
  constructor(
    public readonly reason: 'soft_deleted' | 'expired' | 'not_found' | 'cross_user' | 'hmac_invalid'
  ) {
    super(`Trusted-device cookie rejected: ${reason}`);
  }
}

// ---------------------------------------------------------------------------
// Token lifecycle — thin delegates over @client/shared/crypto primitives
// ---------------------------------------------------------------------------

export type GeneratedTrustedDeviceToken = GeneratedToken;

/** Mint a fresh CSPRNG-sourced trusted-device token. Delegates verbatim
 * to crypto.generateToken; byte-for-byte parity with S77 + S95 + S97 +
 * S102 token issuers (asserted by the parity test). */
export function generateTrustedDeviceToken(): GeneratedTrustedDeviceToken {
  return generateToken();
}

/** Hash a plaintext trusted-device token. Delegates verbatim to
 * crypto.hashToken (SHA-256 hex digest, 64 chars). */
export function hashTrustedDeviceToken(plaintext: string): string {
  return hashToken(plaintext);
}

/** Compute the expiry moment from the issuance moment + the canonical
 * TTL_DAYS. Delegates to crypto.computeTokenExpiry. */
export function computeTrustedDeviceExpiry(issuedAt: Date): Date {
  return computeTokenExpiry(issuedAt, TRUSTED_DEVICE_DEFAULT_TTL_DAYS);
}

/** Build the user-facing per-device untrust confirm link. */
export function buildTrustedDeviceUntrustConfirmLink(
  plaintext: string,
  deviceId: number,
  baseUrl?: string
): string {
  const base = `${baseUrl ?? TRUSTED_DEVICE_UNTRUST_CONFIRM_BASE_URL_DEFAULT}/${deviceId}/confirm`;
  return buildTokenLink({ plaintext, baseUrl: base });
}

/** Build the user-facing untrust-all (panic) confirm link. */
export function buildTrustedDeviceUntrustAllConfirmLink(
  plaintext: string,
  baseUrl?: string
): string {
  const base = `${baseUrl ?? TRUSTED_DEVICE_UNTRUST_CONFIRM_BASE_URL_DEFAULT}/untrust-all/confirm`;
  return buildTokenLink({ plaintext, baseUrl: base });
}

// ---------------------------------------------------------------------------
// parseUserAgentLabel — deterministic short browser/OS label
// ---------------------------------------------------------------------------

/** Parse a navigator.userAgent string into a short deterministic label
 * suitable for display in the trusted-devices list ("Chrome on macOS",
 * "Safari on iOS", "Firefox on Linux"). Pure; no UA-parsing dep — the
 * detection ladder covers ~99% of real-world UAs and falls back to
 * "Unknown browser" for everything else.
 *
 * Ordering matters: Edge and Opera identify as Chrome too, so they must
 * be detected first.
 */
export function parseUserAgentLabel(userAgent: string | null | undefined): string {
  if (!userAgent || typeof userAgent !== 'string') return 'Unknown browser';
  const ua = userAgent;

  let browser: string;
  if (/\bEdg\//.test(ua)) browser = 'Edge';
  else if (/\bOPR\//.test(ua) || /\bOpera\//.test(ua)) browser = 'Opera';
  else if (/\bFirefox\//.test(ua)) browser = 'Firefox';
  else if (/\bChrome\//.test(ua)) browser = 'Chrome';
  else if (/\bSafari\//.test(ua) && /\bVersion\//.test(ua)) browser = 'Safari';
  else return 'Unknown browser';

  let os: string;
  if (/\biPhone\b|\biPad\b|\biPod\b/.test(ua)) os = 'iOS';
  else if (/\bAndroid\b/.test(ua)) os = 'Android';
  else if (/\bMac OS X\b|\bMacintosh\b/.test(ua)) os = 'macOS';
  else if (/\bWindows\b/.test(ua)) os = 'Windows';
  else if (/\bLinux\b|\bCrOS\b/.test(ua)) os = 'Linux';
  else return browser;

  return `${browser} on ${os}`;
}
