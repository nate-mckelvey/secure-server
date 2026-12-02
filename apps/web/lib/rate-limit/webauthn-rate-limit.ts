/**
 * apps/web/lib/rate-limit/webauthn-rate-limit.ts
 *
 * S102 — THIN DELEGATE over apps/web/lib/rate-limit/per-key.ts. THIRD
 * consumer of the S99 per-key primitive. Rule-of-three CONFIRMED — per-key
 * is codified as the canonical rate-limit primitive for any new user-facing
 * security-action surface (alongside S97 force-reauth + S98 totp).
 *
 * Key shapes preserved verbatim (per-key namespace isolation; failures on
 * one DO NOT poison the other):
 *   `webauthn_enroll_verify:rate:user:<userId>`  (5/hour)
 *   `webauthn_signin_verify:rate:user:<userId>`  (10/hour — slightly higher
 *     than TOTP because hardware-key sign-in has natural retries on touch
 *     failures + browser-prompt rejections)
 *
 * Without Redis the limit still applies from process memory (per-key.ts).
 *
 * S104 — CODIFIED CANONICAL-PERMANENT (carry-86 CLOSED PERMANENTLY).
 *   The thin delegate over per-key.ts is the CANONICAL shape for any new
 *   user-facing security-action rate-limit surface. Do NOT inline
 *   `checkPerKeyRateLimit` at the consumer call site. See per-key.ts
 *   header for the full S104 codification.
 */

import {
  WEBAUTHN_ENROLL_VERIFY_MAX_PER_HOUR,
  WEBAUTHN_SIGNIN_VERIFY_MAX_PER_HOUR,
  WEBAUTHN_VERIFY_RATE_WINDOW_SECONDS,
} from '@client/shared';
import type { Redis } from 'ioredis';

import {
  __resetPerKeyRateLimitConnectionForTests,
  checkPerKeyRateLimit,
  type PerKeyRateLimitOutcome,
} from './per-key';

const ENROLL_VERIFY_KEY_PREFIX = 'webauthn_enroll_verify:rate:user:';
const SIGNIN_VERIFY_KEY_PREFIX = 'webauthn_signin_verify:rate:user:';

export function __resetWebauthnRateLimitConnectionForTests(): void {
  __resetPerKeyRateLimitConnectionForTests();
}

export type WebauthnRateLimitOutcome = PerKeyRateLimitOutcome;

export async function checkWebauthnEnrollVerifyRateLimit(opts: {
  userId: number;
  client?: Redis | null;
}): Promise<WebauthnRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `${ENROLL_VERIFY_KEY_PREFIX}${opts.userId}`,
    maxPerWindow: WEBAUTHN_ENROLL_VERIFY_MAX_PER_HOUR,
    windowSeconds: WEBAUTHN_VERIFY_RATE_WINDOW_SECONDS,
    sentryArea: 'webauthn_enroll_verify_rate_limit',
    sentryExtra: { userId: opts.userId },
    client: opts.client,
  });
}

export async function checkWebauthnSignInVerifyRateLimit(opts: {
  userId: number;
  client?: Redis | null;
}): Promise<WebauthnRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `${SIGNIN_VERIFY_KEY_PREFIX}${opts.userId}`,
    maxPerWindow: WEBAUTHN_SIGNIN_VERIFY_MAX_PER_HOUR,
    windowSeconds: WEBAUTHN_VERIFY_RATE_WINDOW_SECONDS,
    sentryArea: 'webauthn_signin_verify_rate_limit',
    sentryExtra: { userId: opts.userId },
    client: opts.client,
  });
}
