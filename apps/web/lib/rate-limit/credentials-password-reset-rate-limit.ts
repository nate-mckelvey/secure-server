/**
 * apps/web/lib/rate-limit/credentials-password-reset-rate-limit.ts
 *
 * S256 Path PE-3 — per-USER request budget for the forgot-password flow.
 * Thin delegate over per-key.ts (the S104 CANONICAL-PERMANENT shape for
 * user-facing security-action rate-limit surfaces — clones
 * force-reauth-rate-limit.ts).
 *
 * Keyed by the RESOLVED userId (the request action looks the user up by
 * normalized email first): unknown emails never consume budget and never
 * touch Redis, so the limiter itself cannot become an enumeration oracle.
 * 5/24h mirrors the S97 ACCOUNT_SECURITY shape — re-requesting a reset
 * link is legitimate but rare; a mail-bombing run against one victim dies
 * at 5 messages/day. The per-IP 10/h surface
 * (`credentials_password_reset_request`) is the outer ring.
 *
 * On 'limited' the caller SILENT-DROPS behind the constant response — it
 * never surfaces a rate-limit error (enumeration safety: an error would
 * reveal that the email resolves to an account).
 */

import {
  CREDENTIALS_PASSWORD_RESET_REQUEST_MAX_PER_DAY,
  CREDENTIALS_PASSWORD_RESET_REQUEST_RATE_WINDOW_HOURS,
} from '@client/shared';
import type { Redis } from 'ioredis';

import {
  __resetPerKeyRateLimitConnectionForTests,
  checkPerKeyRateLimit,
  type PerKeyRateLimitOutcome,
} from './per-key';

const RATE_KEY_PREFIX = 'credentials_password_reset:rate:user:';
const RATE_WINDOW_SECONDS = CREDENTIALS_PASSWORD_RESET_REQUEST_RATE_WINDOW_HOURS * 60 * 60;

/** Test-only reset hook — delegates to the shared per-key singleton reset. */
export function __resetCredentialsPasswordResetRateLimitConnectionForTests(): void {
  __resetPerKeyRateLimitConnectionForTests();
}

export type CredentialsPasswordResetRateLimitOutcome = PerKeyRateLimitOutcome;

/**
 * Check + increment the per-user reset-request counter. Fail-open on
 * Redis-dormant (S97 codification, inherited via checkPerKeyRateLimit).
 */
export async function checkCredentialsPasswordResetRateLimit(opts: {
  userId: number;
  client?: Redis | null;
}): Promise<CredentialsPasswordResetRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `${RATE_KEY_PREFIX}${opts.userId}`,
    maxPerWindow: CREDENTIALS_PASSWORD_RESET_REQUEST_MAX_PER_DAY,
    windowSeconds: RATE_WINDOW_SECONDS,
    sentryArea: 'credentials_password_reset_rate_limit',
    sentryExtra: { userId: opts.userId },
    client: opts.client,
  });
}
