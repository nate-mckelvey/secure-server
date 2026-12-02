/**
 * apps/web/lib/rate-limit/per-ip.ts
 *
 * S99 — Per-IP rate-limit consumer over the apps/web/lib/rate-limit/per-key.ts
 * canonical primitive. SECOND defense layer over the existing per-userId
 * rate-limit primitive — closes carries 81 + 87 + 89 + 2 NEW S99 surfaces
 * (totp disable/regenerate confirm).
 *
 * Threat model:
 *   The per-userId rate-limit (S97 + S98) is impotent against a
 *   distributed attacker rotating session cookies + grabbing many tokens
 *   from many accounts. Per-IP at /16 (IPv4) or /48 (IPv6) granularity
 *   raises the cost of bulk attacks without locking out legitimate users
 *   sharing a NAT'd IP range (the truncation matches typical CGN +
 *   campus + office network sizes).
 *
 * Key construction:
 *   `${PER_IP_RATE_LIMIT_KEY_PREFIXES[surface]}${truncatedIp}`
 *   where `truncatedIp` is the output of `@client/shared/truncateClientIp`
 *   (CIDR-style string, e.g. "203.0.0.0/16"), taken from the right-most
 *   non-loopback x-forwarded-for entry — the one our own proxy wrote.
 *   When no address can be read the request counts against the shared
 *   UNKNOWN_IP_BUCKET instead of skipping the limit. A client cannot put
 *   itself there (nginx always appends the real address), so that bucket
 *   only collects genuinely address-less internal traffic.
 *
 * Without Redis the limit still applies, from process memory — see
 * `checkPerKeyRateLimit`.
 *
 * Budgets per Q2 — see `@client/shared/per-ip-rate-limit` for the named
 * constants. Tune via that module.
 *
 * S104 — CODIFIED CANONICAL-PERMANENT (carry-86 CLOSED PERMANENTLY).
 *   The multi-surface delegate over per-key.ts is the CANONICAL shape for
 *   any new per-IP rate-limit surface. Add a new entry to
 *   `PER_IP_SURFACE_CONFIGS` rather than inlining `checkPerKeyRateLimit`
 *   at a consumer call site. See per-key.ts header for the full S104
 *   codification.
 */

import {
  PER_IP_ADMIN_SET_PASSWORD_MAX_PER_HOUR,
  PER_IP_CREDENTIALS_PASSWORD_RESET_CONFIRM_MAX_PER_HOUR,
  PER_IP_CREDENTIALS_PASSWORD_RESET_REQUEST_MAX_PER_HOUR,
  PER_IP_CREDENTIALS_SIGNIN_MAX_PER_HOUR,
  PER_IP_EMAIL_OTP_DISABLE_CONFIRM_MAX_PER_HOUR,
  PER_IP_FORCE_REAUTH_CONFIRM_MAX_PER_HOUR,
  PER_IP_RATE_LIMIT_KEY_PREFIXES,
  PER_IP_RATE_LIMIT_WINDOW_SECONDS,
  PER_IP_TOTP_DISABLE_CONFIRM_MAX_PER_HOUR,
  PER_IP_TOTP_REGENERATE_CONFIRM_MAX_PER_HOUR,
  PER_IP_TOTP_SIGNIN_VERIFY_MAX_PER_HOUR,
  truncateClientIp,
  type PerIpRateLimitSurface,
} from '@client/shared';
import type { Redis } from 'ioredis';

import { checkPerKeyRateLimit, type PerKeyRateLimitOutcome } from './per-key';

/**
 * Per-surface budget + sentryArea config. Centralizing here means the per-IP
 * surface set is a single source of truth (the rate-limit section of
 * /admin/production-health derives its filter dropdown + KPI partition
 * from this).
 */
export const PER_IP_SURFACE_CONFIGS = {
  force_reauth_confirm: {
    keyPrefix: PER_IP_RATE_LIMIT_KEY_PREFIXES.force_reauth_confirm,
    maxPerWindow: PER_IP_FORCE_REAUTH_CONFIRM_MAX_PER_HOUR,
    sentryArea: 'per_ip_force_reauth_confirm_rate_limit',
  },
  totp_signin_verify: {
    keyPrefix: PER_IP_RATE_LIMIT_KEY_PREFIXES.totp_signin_verify,
    maxPerWindow: PER_IP_TOTP_SIGNIN_VERIFY_MAX_PER_HOUR,
    sentryArea: 'per_ip_totp_signin_verify_rate_limit',
  },
  totp_disable_confirm: {
    keyPrefix: PER_IP_RATE_LIMIT_KEY_PREFIXES.totp_disable_confirm,
    maxPerWindow: PER_IP_TOTP_DISABLE_CONFIRM_MAX_PER_HOUR,
    sentryArea: 'per_ip_totp_disable_confirm_rate_limit',
  },
  totp_regenerate_confirm: {
    keyPrefix: PER_IP_RATE_LIMIT_KEY_PREFIXES.totp_regenerate_confirm,
    maxPerWindow: PER_IP_TOTP_REGENERATE_CONFIRM_MAX_PER_HOUR,
    sentryArea: 'per_ip_totp_regenerate_confirm_rate_limit',
  },
  email_otp_disable_confirm: {
    keyPrefix: PER_IP_RATE_LIMIT_KEY_PREFIXES.email_otp_disable_confirm,
    maxPerWindow: PER_IP_EMAIL_OTP_DISABLE_CONFIRM_MAX_PER_HOUR,
    sentryArea: 'per_ip_email_otp_disable_confirm_rate_limit',
  },
  admin_set_password: {
    keyPrefix: PER_IP_RATE_LIMIT_KEY_PREFIXES.admin_set_password,
    maxPerWindow: PER_IP_ADMIN_SET_PASSWORD_MAX_PER_HOUR,
    sentryArea: 'per_ip_admin_set_password_rate_limit',
  },
  credentials_signin: {
    keyPrefix: PER_IP_RATE_LIMIT_KEY_PREFIXES.credentials_signin,
    maxPerWindow: PER_IP_CREDENTIALS_SIGNIN_MAX_PER_HOUR,
    sentryArea: 'per_ip_credentials_signin_rate_limit',
  },
  credentials_password_reset_request: {
    keyPrefix: PER_IP_RATE_LIMIT_KEY_PREFIXES.credentials_password_reset_request,
    maxPerWindow: PER_IP_CREDENTIALS_PASSWORD_RESET_REQUEST_MAX_PER_HOUR,
    sentryArea: 'per_ip_credentials_password_reset_request_rate_limit',
  },
  credentials_password_reset_confirm: {
    keyPrefix: PER_IP_RATE_LIMIT_KEY_PREFIXES.credentials_password_reset_confirm,
    maxPerWindow: PER_IP_CREDENTIALS_PASSWORD_RESET_CONFIRM_MAX_PER_HOUR,
    sentryArea: 'per_ip_credentials_password_reset_confirm_rate_limit',
  },
} as const satisfies Record<
  PerIpRateLimitSurface,
  { keyPrefix: string; maxPerWindow: number; sentryArea: string }
>;

export type PerIpRateLimitOutcome = PerKeyRateLimitOutcome;

/**
 * Requests whose client address can't be read share one bucket per surface
 * rather than skipping the limit — a missing header must not be a way
 * around it.
 */
export const UNKNOWN_IP_BUCKET = 'unknown';

export interface CheckPerIpRateLimitOptions {
  /** Which user-facing surface is being rate-limited. */
  surface: PerIpRateLimitSurface;
  /** Raw x-forwarded-for header value (or null). */
  xForwardedFor: string | null | undefined;
  /** Optional client injection for tests. */
  client?: Redis | null;
}

/**
 * Check + increment the per-IP rate-limit counter for the supplied surface.
 *
 * Returns a discriminated outcome. Callers should treat 'allowed' /
 * 'redis_unconfigured' / 'redis_unreachable' as "request allowed" +
 * 'limited' as "throw the surface's typed rate-limit error".
 */
export async function checkPerIpRateLimit(
  opts: CheckPerIpRateLimitOptions
): Promise<PerIpRateLimitOutcome> {
  const truncatedIp = truncateClientIp(opts.xForwardedFor) ?? UNKNOWN_IP_BUCKET;

  const config = PER_IP_SURFACE_CONFIGS[opts.surface];

  return checkPerKeyRateLimit({
    key: `${config.keyPrefix}${truncatedIp}`,
    maxPerWindow: config.maxPerWindow,
    windowSeconds: PER_IP_RATE_LIMIT_WINDOW_SECONDS,
    sentryArea: config.sentryArea,
    sentryExtra: { surface: opts.surface, truncatedIp },
    client: opts.client,
  });
}
