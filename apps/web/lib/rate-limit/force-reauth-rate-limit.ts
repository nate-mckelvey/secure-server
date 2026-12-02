/**
 * apps/web/lib/rate-limit/force-reauth-rate-limit.ts
 *
 * S97 original / S99 RULE-OF-THREE CONSOLIDATION — now a THIN DELEGATE
 * over apps/web/lib/rate-limit/per-key.ts. Preserves the prior public API
 * (`checkForceReauthRateLimit` + `ForceReauthRateLimitOutcome` +
 * `__resetForceReauthRateLimitConnectionForTests`) so the S97 consumer at
 * `requestSelfServiceForceReauthAction` continues to compile unchanged.
 *
 * The byte-for-byte behavioral parity vs the prior inline expression is
 * locked in by `per-key.test.ts`'s LOAD-BEARING parity assertions.
 *
 * Key shape preserved verbatim: `force_reauth:rate:user:<userId>`. Window
 * = 24 hours (ACCOUNT_SECURITY_REQUEST_RATE_WINDOW_HOURS * 3600). Limit =
 * ACCOUNT_SECURITY_REQUEST_MAX_PER_DAY. Sentry tag area preserved:
 * `force_reauth_rate_limit`.
 *
 * S104 — CODIFIED CANONICAL-PERMANENT (carry-86 CLOSED PERMANENTLY).
 *   The thin delegate over per-key.ts is the CANONICAL shape for any new
 *   user-facing security-action rate-limit surface. Do NOT inline
 *   `checkPerKeyRateLimit` at the consumer call site — surface-specific
 *   namespace + budget + Sentry-tag isolation lives here, not in the
 *   action file. See per-key.ts header for the full S104 codification.
 */

import { ACCOUNT_SECURITY_REQUEST_MAX_PER_DAY } from '@client/shared';
import type { Redis } from 'ioredis';

import {
  __resetPerKeyRateLimitConnectionForTests,
  checkPerKeyRateLimit,
  type PerKeyRateLimitOutcome,
} from './per-key';

const RATE_KEY_PREFIX = 'force_reauth:rate:user:';
const RATE_WINDOW_SECONDS = 24 * 60 * 60;

/**
 * Test-only reset hook — delegates to the shared per-key singleton reset.
 * Retained as a separate export so the S97 test suite calls site need not
 * change.
 */
export function __resetForceReauthRateLimitConnectionForTests(): void {
  __resetPerKeyRateLimitConnectionForTests();
}

export type ForceReauthRateLimitOutcome = PerKeyRateLimitOutcome;

/**
 * Check + increment the rate-limit counter for the supplied userId.
 * Thin delegate over `checkPerKeyRateLimit` with the surface-specific
 * key prefix + budget + Sentry tag.
 */
export async function checkForceReauthRateLimit(opts: {
  userId: number;
  client?: Redis | null;
}): Promise<ForceReauthRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `${RATE_KEY_PREFIX}${opts.userId}`,
    maxPerWindow: ACCOUNT_SECURITY_REQUEST_MAX_PER_DAY,
    windowSeconds: RATE_WINDOW_SECONDS,
    sentryArea: 'force_reauth_rate_limit',
    sentryExtra: { userId: opts.userId },
    client: opts.client,
  });
}
