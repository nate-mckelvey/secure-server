/**
 * apps/web/lib/rate-limit/email-otp-rate-limit.ts
 *
 * S112 — Per-userId rate-limit delegate for the email-OTP 2FA surface.
 * SIXTH per-userId consumer of the S104 canonical-permanent thin-delegate
 * shape (extends the 5 prior: force-reauth + totp + webauthn + trusted-
 * device + push). Per-key Redis primitive at `./per-key.ts`.
 *
 * Four distinct rate-limit keys for the email-OTP surface (per Q4 sign-off):
 *
 *   Key shape                                                 Budget       Window
 *   -------------------------------------------------------   ---------    --------
 *   email_otp_enroll_send:rate:user:<userId>                  3            1 hour
 *   email_otp_enroll_verify:rate:user:<userId>                5           15 minutes
 *   email_otp_signin_send:rate:user:<userId>                  3            1 hour
 *   email_otp_signin_verify:rate:user:<userId>                5           15 minutes
 *
 * The send + verify windows are DELIBERATELY distinct (mirrors S98 TOTP
 * enroll-vs-signin isolation): typos at enrollment must NOT poison the
 * sign-in path; brute-force at sign-in must NOT poison the enroll path.
 * The 4-key partition gives each path its own isolated budget.
 *
 * Fail-open posture preserved verbatim from per-key.ts (REDIS_URL unset →
 * allowed; Redis call throws → allowed + Sentry capture).
 */

import {
  EMAIL_OTP_SEND_MAX_PER_HOUR,
  EMAIL_OTP_SEND_RATE_WINDOW_SECONDS,
  EMAIL_OTP_VERIFY_MAX_PER_15_MIN,
  EMAIL_OTP_VERIFY_RATE_WINDOW_SECONDS,
} from '@client/shared';
import type { Redis } from 'ioredis';

import {
  __resetPerKeyRateLimitConnectionForTests,
  checkPerKeyRateLimit,
  type PerKeyRateLimitOutcome,
} from './per-key';

const ENROLL_SEND_KEY_PREFIX = 'email_otp_enroll_send:rate:user:';
const ENROLL_VERIFY_KEY_PREFIX = 'email_otp_enroll_verify:rate:user:';
const SIGNIN_SEND_KEY_PREFIX = 'email_otp_signin_send:rate:user:';
const SIGNIN_VERIFY_KEY_PREFIX = 'email_otp_signin_verify:rate:user:';

/**
 * Test-only reset hook — delegates to the shared per-key singleton reset.
 */
export function __resetEmailOtpRateLimitConnectionForTests(): void {
  __resetPerKeyRateLimitConnectionForTests();
}

export type EmailOtpRateLimitOutcome = PerKeyRateLimitOutcome;

/**
 * Check + increment the enrollment-send rate-limit counter.
 * 3 sends per hour per userId.
 */
export async function checkEmailOtpEnrollSendRateLimit(opts: {
  userId: number;
  client?: Redis | null;
}): Promise<EmailOtpRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `${ENROLL_SEND_KEY_PREFIX}${opts.userId}`,
    maxPerWindow: EMAIL_OTP_SEND_MAX_PER_HOUR,
    windowSeconds: EMAIL_OTP_SEND_RATE_WINDOW_SECONDS,
    sentryArea: 'email_otp_enroll_send_rate_limit',
    sentryExtra: { userId: opts.userId },
    client: opts.client,
  });
}

/**
 * Check + increment the enrollment-verify rate-limit counter.
 * 5 verifies per 15-minute window per userId.
 */
export async function checkEmailOtpEnrollVerifyRateLimit(opts: {
  userId: number;
  client?: Redis | null;
}): Promise<EmailOtpRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `${ENROLL_VERIFY_KEY_PREFIX}${opts.userId}`,
    maxPerWindow: EMAIL_OTP_VERIFY_MAX_PER_15_MIN,
    windowSeconds: EMAIL_OTP_VERIFY_RATE_WINDOW_SECONDS,
    sentryArea: 'email_otp_enroll_verify_rate_limit',
    sentryExtra: { userId: opts.userId },
    client: opts.client,
  });
}

/**
 * Check + increment the sign-in-send rate-limit counter.
 * 3 sends per hour per userId; distinct from the enrollment-send key so
 * typos at enroll don't poison sign-in defense and vice versa.
 */
export async function checkEmailOtpSignInSendRateLimit(opts: {
  userId: number;
  client?: Redis | null;
}): Promise<EmailOtpRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `${SIGNIN_SEND_KEY_PREFIX}${opts.userId}`,
    maxPerWindow: EMAIL_OTP_SEND_MAX_PER_HOUR,
    windowSeconds: EMAIL_OTP_SEND_RATE_WINDOW_SECONDS,
    sentryArea: 'email_otp_signin_send_rate_limit',
    sentryExtra: { userId: opts.userId },
    client: opts.client,
  });
}

/**
 * Check + increment the sign-in-verify rate-limit counter.
 * 5 verifies per 15-minute window per userId.
 */
export async function checkEmailOtpSignInVerifyRateLimit(opts: {
  userId: number;
  client?: Redis | null;
}): Promise<EmailOtpRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `${SIGNIN_VERIFY_KEY_PREFIX}${opts.userId}`,
    maxPerWindow: EMAIL_OTP_VERIFY_MAX_PER_15_MIN,
    windowSeconds: EMAIL_OTP_VERIFY_RATE_WINDOW_SECONDS,
    sentryArea: 'email_otp_signin_verify_rate_limit',
    sentryExtra: { userId: opts.userId },
    client: opts.client,
  });
}
