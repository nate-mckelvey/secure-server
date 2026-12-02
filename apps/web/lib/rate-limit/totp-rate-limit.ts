/**
 * apps/web/lib/rate-limit/totp-rate-limit.ts
 *
 * S98 original / S99 RULE-OF-THREE CONSOLIDATION — now a THIN DELEGATE
 * over apps/web/lib/rate-limit/per-key.ts. Preserves the prior public API
 * (`checkTotpEnrollVerifyRateLimit` + `checkTotpSignInVerifyRateLimit` +
 * `TotpRateLimitOutcome` + `__resetTotpRateLimitConnectionForTests`) so
 * the S98 consumers at the 2FA Server Actions continue to compile
 * unchanged.
 *
 * The byte-for-byte behavioral parity vs the prior inline expression is
 * locked in by `per-key.test.ts`'s LOAD-BEARING parity assertions.
 *
 * Key shapes preserved verbatim:
 *   `totp_enroll_verify:rate:user:<userId>` (5/hour)
 *   `totp_signin_verify:rate:user:<userId>` (5/hour)
 *
 * Distinct keys per Q5 sign-off (different threat models — enrollment
 * typos vs sign-in brute-force; failures on one DO NOT poison the other).
 *
 * Sentry tag areas preserved: `totp_enroll_verify_rate_limit` +
 * `totp_signin_verify_rate_limit`.
 *
 * S104 — CODIFIED CANONICAL-PERMANENT (carry-86 CLOSED PERMANENTLY).
 *   The thin delegate over per-key.ts is the CANONICAL shape for any new
 *   user-facing security-action rate-limit surface. Do NOT inline
 *   `checkPerKeyRateLimit` at the consumer call site. See per-key.ts
 *   header for the full S104 codification.
 */

import {
  TOTP_ENROLL_VERIFY_MAX_PER_HOUR,
  TOTP_SIGNIN_VERIFY_MAX_PER_HOUR,
  TOTP_VERIFY_RATE_WINDOW_SECONDS,
} from '@client/shared';
import type { Redis } from 'ioredis';

import {
  __resetPerKeyRateLimitConnectionForTests,
  checkPerKeyRateLimit,
  type PerKeyRateLimitOutcome,
} from './per-key';

const ENROLL_VERIFY_KEY_PREFIX = 'totp_enroll_verify:rate:user:';
const SIGNIN_VERIFY_KEY_PREFIX = 'totp_signin_verify:rate:user:';

/**
 * Test-only reset hook — delegates to the shared per-key singleton reset.
 * Retained so the S98 test suite call sites need not change.
 */
export function __resetTotpRateLimitConnectionForTests(): void {
  __resetPerKeyRateLimitConnectionForTests();
}

export type TotpRateLimitOutcome = PerKeyRateLimitOutcome;

/**
 * Check + increment the enrollment-verify rate-limit counter. Per-userId;
 * distinct Redis key from sign-in verify so typos at enrollment don't
 * poison sign-in defense.
 */
export async function checkTotpEnrollVerifyRateLimit(opts: {
  userId: number;
  client?: Redis | null;
}): Promise<TotpRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `${ENROLL_VERIFY_KEY_PREFIX}${opts.userId}`,
    maxPerWindow: TOTP_ENROLL_VERIFY_MAX_PER_HOUR,
    windowSeconds: TOTP_VERIFY_RATE_WINDOW_SECONDS,
    sentryArea: 'totp_enroll_verify_rate_limit',
    sentryExtra: { userId: opts.userId },
    client: opts.client,
  });
}

/**
 * Check + increment the sign-in-verify rate-limit counter. Distinct
 * Redis key from enrollment so attacker brute-force is isolated.
 */
export async function checkTotpSignInVerifyRateLimit(opts: {
  userId: number;
  client?: Redis | null;
}): Promise<TotpRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `${SIGNIN_VERIFY_KEY_PREFIX}${opts.userId}`,
    maxPerWindow: TOTP_SIGNIN_VERIFY_MAX_PER_HOUR,
    windowSeconds: TOTP_VERIFY_RATE_WINDOW_SECONDS,
    sentryArea: 'totp_signin_verify_rate_limit',
    sentryExtra: { userId: opts.userId },
    client: opts.client,
  });
}
