/**
 * apps/web/lib/session-auth-time.ts
 *
 * `authTime` (Unix seconds) is when the user actually signed in. Unlike the
 * JWT's `iat`, which Auth.js re-stamps every time it re-encodes the cookie,
 * it only moves at sign-in or through a server-proven renewal
 * (lib/session-updates.ts). Force-reauth revocation compares against it and
 * it caps every session at SESSION_MAX_AGE_SECONDS, however active.
 *
 * Edge-safe (no Node APIs): auth.config.ts runs it in middleware too.
 */

export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * A token with no `authTime` predates this claim and cannot be dated, so it
 * is treated as expired: the holder signs in once more.
 */
export function isSessionPastMaxAge(authTime: unknown, now: number = nowSeconds()): boolean {
  return (
    typeof authTime !== 'number' ||
    !Number.isFinite(authTime) ||
    now - authTime > SESSION_MAX_AGE_SECONDS
  );
}
