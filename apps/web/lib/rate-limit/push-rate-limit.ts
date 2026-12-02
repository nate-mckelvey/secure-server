/**
 * apps/web/lib/rate-limit/push-rate-limit.ts
 *
 * S105 — THIN DELEGATE over apps/web/lib/rate-limit/per-key.ts. FIFTH
 * consumer of the S99 per-key primitive (after S97 force-reauth + S98 totp
 * + S102 webauthn + S103 trusted-device). Promotes the per-key canonical-
 * permanent codification (S104) from N=4 thin delegates to N=5 — rule-of-
 * five at S105.
 *
 * Key shapes preserved verbatim (per-key namespace isolation; failures on
 * one DO NOT poison the other):
 *   `push_enroll_verify:rate:user:<userId>`  (5/hour — mirrors TOTP+WebAuthn)
 *   `push_signin_verify:rate:user:<userId>`  (10/hour — mirrors WebAuthn
 *                                              sign-in; natural retries on
 *                                              mismatched-number-tap)
 *
 * Without Redis the limit still applies from process memory (per-key.ts).
 *
 * S104 — CANONICAL-PERMANENT codification (carry-86 CLOSED PERMANENTLY).
 *   This thin delegate over per-key.ts is the CANONICAL shape for any new
 *   user-facing security-action rate-limit surface. Do NOT inline
 *   `checkPerKeyRateLimit` at the consumer call site. See per-key.ts header
 *   for the full S104 codification. S105 extends this canon to N=5.
 */

import {
  PUSH_ENROLL_VERIFY_MAX_PER_HOUR,
  PUSH_SIGNIN_VERIFY_MAX_PER_HOUR,
  PUSH_VERIFY_RATE_WINDOW_SECONDS,
} from '@client/shared';
import type { Redis } from 'ioredis';

import {
  __resetPerKeyRateLimitConnectionForTests,
  checkPerKeyRateLimit,
  type PerKeyRateLimitOutcome,
} from './per-key';

const ENROLL_VERIFY_KEY_PREFIX = 'push_enroll_verify:rate:user:';
const SIGNIN_VERIFY_KEY_PREFIX = 'push_signin_verify:rate:user:';

export function __resetPushRateLimitConnectionForTests(): void {
  __resetPerKeyRateLimitConnectionForTests();
}

export type PushRateLimitOutcome = PerKeyRateLimitOutcome;

export async function checkPushEnrollVerifyRateLimit(opts: {
  userId: number;
  client?: Redis | null;
}): Promise<PushRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `${ENROLL_VERIFY_KEY_PREFIX}${opts.userId}`,
    maxPerWindow: PUSH_ENROLL_VERIFY_MAX_PER_HOUR,
    windowSeconds: PUSH_VERIFY_RATE_WINDOW_SECONDS,
    sentryArea: 'push_enroll_verify_rate_limit',
    sentryExtra: { userId: opts.userId },
    client: opts.client,
  });
}

export async function checkPushSignInVerifyRateLimit(opts: {
  userId: number;
  client?: Redis | null;
}): Promise<PushRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `${SIGNIN_VERIFY_KEY_PREFIX}${opts.userId}`,
    maxPerWindow: PUSH_SIGNIN_VERIFY_MAX_PER_HOUR,
    windowSeconds: PUSH_VERIFY_RATE_WINDOW_SECONDS,
    sentryArea: 'push_signin_verify_rate_limit',
    sentryExtra: { userId: opts.userId },
    client: opts.client,
  });
}
