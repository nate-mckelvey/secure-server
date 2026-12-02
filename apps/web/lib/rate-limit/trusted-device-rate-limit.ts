/**
 * apps/web/lib/rate-limit/trusted-device-rate-limit.ts
 *
 * S103 — THIN DELEGATE over apps/web/lib/rate-limit/per-key.ts. FOURTH
 * consumer of the S99 per-key primitive (after S97 force-reauth + S98 totp
 * + S102 webauthn). Per-key was codified as canonical at S102's rule-of-
 * three confirmation; S103 deepens the canon at N=4.
 *
 * Key shape:
 *   `trusted_device_untrust:rate:user:<userId>` (5/hour — matches S97
 *     force-reauth request cadence)
 *
 * Fail-open posture inherited from per-key.ts (S97 codification).
 *
 * S104 — CODIFIED CANONICAL-PERMANENT (carry-86 CLOSED PERMANENTLY).
 *   The thin delegate over per-key.ts is the CANONICAL shape for any new
 *   user-facing security-action rate-limit surface. Do NOT inline
 *   `checkPerKeyRateLimit` at the consumer call site. See per-key.ts
 *   header for the full S104 codification.
 */

import {
  TRUSTED_DEVICE_UNTRUST_REQUEST_MAX_PER_HOUR,
  TRUSTED_DEVICE_UNTRUST_REQUEST_WINDOW_SECONDS,
} from '@client/shared';
import type { Redis } from 'ioredis';

import {
  __resetPerKeyRateLimitConnectionForTests,
  checkPerKeyRateLimit,
  type PerKeyRateLimitOutcome,
} from './per-key';

const UNTRUST_REQUEST_KEY_PREFIX = 'trusted_device_untrust:rate:user:';

export function __resetTrustedDeviceRateLimitConnectionForTests(): void {
  __resetPerKeyRateLimitConnectionForTests();
}

export type TrustedDeviceRateLimitOutcome = PerKeyRateLimitOutcome;

export async function checkTrustedDeviceUntrustRequestRateLimit(opts: {
  userId: number;
  client?: Redis | null;
}): Promise<TrustedDeviceRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `${UNTRUST_REQUEST_KEY_PREFIX}${opts.userId}`,
    maxPerWindow: TRUSTED_DEVICE_UNTRUST_REQUEST_MAX_PER_HOUR,
    windowSeconds: TRUSTED_DEVICE_UNTRUST_REQUEST_WINDOW_SECONDS,
    sentryArea: 'trusted_device_untrust_request_rate_limit',
    sentryExtra: { userId: opts.userId },
    client: opts.client,
  });
}
