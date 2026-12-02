/**
 * packages/shared/src/credentials-password.ts
 *
 * S255 Path PE-2 — pure password-verification core for the DORMANT
 * Auth.js Credentials provider. Consumed by the authorize() core at
 * apps/web/lib/credentials-auth/. NO DB access, NO env access — pure
 * functions over the stored hash string, fully unit-testable.
 *
 * STORED-FORMAT DISPATCH:
 *   - `$2y$`/`$2a$`/`$2b$` 60-char → bcrypt verify. bcryptjs verifies the
 *     PHP `$2y$` prefix natively (same algorithm as `$2a$`/`$2b$`).
 *   - anything else → REFUSE ('unsupported_format'). Never a
 *     fallthrough compare: an unrecognized stored format (including an
 *     unsalted 32-hex MD5 digest from a legacy site's login) must fail
 *     closed, not get string-compared.
 *
 * WHY bcryptjs (the dependency pin, recorded here + in the PE-2 PR):
 *   - Pure JS — no node-gyp native build on the Cloudways droplet. The
 *     deploy pipeline runs `pnpm install --frozen-lockfile --prod` on a
 *     box with no build toolchain guarantee; the native `bcrypt` package
 *     compiles C++ at install time and is the classic deploy-breaker.
 *   - Verifies PHP's `$2y$` prefix natively.
 *   - Battle-tested + zero transitive deps; the ~3-5x slowdown vs native
 *     is acceptable at our auth volume (single-digit logins/day) and is
 *     priced into BCRYPT_COST below.
 *   - argon2 was rejected for the same native-build reason; scrypt
 *     (node:crypto) lacks the $2y$ interop.
 *
 * SECURITY (S88 class): callers NEVER log, audit, or Sentry-forward the
 * password plaintext or the stored hash. Outcomes carry scheme labels +
 * booleans only.
 *
 * NO 'server-only' import (S63 codification — must run in seed scripts,
 * the worker, and Next server contexts alike).
 */

import bcrypt from 'bcryptjs';

// ---------------------------------------------------------------------------
// CONSTANTS
// ---------------------------------------------------------------------------

/**
 * bcrypt cost factor for NEW hashes (PE-3 resets + admin set-password).
 * 10 ≈ 60-100ms per hash in pure-JS bcryptjs on the prod droplet — slow
 * enough to gut offline brute-force, fast enough that a sign-in stays
 * well under the interactive budget. Existing rows carry their own
 * embedded cost and verify as-is.
 */
export const BCRYPT_COST = 10;

/**
 * Defensive input cap applied BEFORE any hashing. bcrypt silently
 * truncates at 72 bytes, and feeding multi-KB "passwords" to a pure-JS
 * KDF is a CPU-DoS vector. Anything longer than this is refused as a
 * plain mismatch (no legacy password is remotely this long).
 */
export const PASSWORD_MAX_LENGTH = 256;

/**
 * Minimum length for NEW passwords set through the PE-3 reset flow
 * (scope v2 D3v2). Applies only where a user CHOOSES a password — the
 * verify path accepts whatever the legacy corpus contains (legacy had
 * no enforced minimum; rejecting short legacy passwords at sign-in
 * would break the "same email + password" migration promise).
 */
export const CREDENTIALS_PASSWORD_MIN_LENGTH = 8;

/**
 * Consecutive-failure threshold that trips the time-based lockout.
 * 5 tolerates fat-fingered retries; a credential-stuffing run trips it
 * immediately. Per-account inner ring — the per-IP rate limit
 * (PER_IP_CREDENTIALS_SIGNIN_MAX_PER_HOUR) is the outer ring.
 */
export const CREDENTIALS_LOGIN_MAX_FAILED_ATTEMPTS = 5;

/**
 * Lockout window in minutes. TIME-BASED — expires on its own with no
 * admin-unlock dependency (scope v2 D2v2). 15 minutes makes online
 * brute-force economically pointless (≈480 guesses/day max) while a
 * locked-out legitimate user just waits or (post-PE-3) resets.
 */
export const CREDENTIALS_LOGIN_LOCKOUT_MINUTES = 15;

// ---------------------------------------------------------------------------
// STORED-FORMAT CLASSIFICATION
// ---------------------------------------------------------------------------

export type StoredPasswordHashFormat = 'bcrypt' | 'unsupported';

// $2a$/$2b$/$2y$ + 2-digit cost + 53 chars of bcrypt-base64 salt+digest.
const BCRYPT_HASH_RE = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

/**
 * Classify a stored hash string by FORMAT (not by the hash_scheme column
 * — the string itself is the source of truth at verify time; the column
 * is observability). Pure.
 */
export function classifyStoredPasswordHash(storedHash: string): StoredPasswordHashFormat {
  if (BCRYPT_HASH_RE.test(storedHash)) return 'bcrypt';
  return 'unsupported';
}

// ---------------------------------------------------------------------------
// VERIFY (stored-format dispatch)
// ---------------------------------------------------------------------------

export type VerifyPasswordOutcome =
  | { ok: true; scheme: 'bcrypt' }
  | { ok: false; kind: 'mismatch'; scheme: 'bcrypt' }
  | { ok: false; kind: 'unsupported_format' };

/**
 * Verify a submitted password against a stored hash via stored-format
 * dispatch. Refuses unrecognized formats (fail-closed). Empty or
 * over-length passwords short-circuit to mismatch WITHOUT touching the
 * KDF (cheap rejection; no timing oracle on the stored format beyond
 * what the uniform caller-side failure message already hides).
 */
export async function verifyPasswordAgainstStoredHash(opts: {
  password: string;
  storedHash: string;
}): Promise<VerifyPasswordOutcome> {
  const format = classifyStoredPasswordHash(opts.storedHash);
  if (format === 'unsupported') {
    return { ok: false, kind: 'unsupported_format' };
  }

  if (opts.password.length === 0 || opts.password.length > PASSWORD_MAX_LENGTH) {
    return { ok: false, kind: 'mismatch', scheme: format };
  }

  const matched = await bcrypt.compare(opts.password, opts.storedHash);
  return matched
    ? { ok: true, scheme: 'bcrypt' }
    : { ok: false, kind: 'mismatch', scheme: 'bcrypt' };
}

/**
 * Hash a password with bcrypt at the house cost factor. Used by the
 * PE-3 reset flow and admin set-password. Caller persists the result +
 * sets hash_scheme='bcrypt'.
 */
export async function hashPasswordBcrypt(password: string): Promise<string> {
  if (password.length === 0 || password.length > PASSWORD_MAX_LENGTH) {
    throw new RangeError(
      `hashPasswordBcrypt: password length must be in [1, ${PASSWORD_MAX_LENGTH}]`
    );
  }
  return bcrypt.hash(password, BCRYPT_COST);
}

// ---------------------------------------------------------------------------
// LOCKOUT POLICY (pure decisions; persistence lives in @client/db)
// ---------------------------------------------------------------------------

export interface CredentialLockoutState {
  failedAttemptCount: number;
  lockedUntil: Date | null;
}

/**
 * True when the credential is inside an active lockout window. Attempts
 * while locked are rejected BEFORE any verify work (and surface the same
 * enumeration-safe failure message as a wrong password).
 */
export function isCredentialLocked(state: CredentialLockoutState, now: Date): boolean {
  return state.lockedUntil !== null && state.lockedUntil.getTime() > now.getTime();
}

export interface AppliedFailedAttempt {
  failedAttemptCount: number;
  lockedUntil: Date | null;
  /** True exactly when THIS failure tripped the threshold. */
  lockedNow: boolean;
}

/**
 * Pure state transition for one failed verify. The first failure after
 * an EXPIRED lockout window restarts the count at 1 (the window served
 * its time-cost purpose); otherwise the count increments and trips a
 * fresh lockout at the threshold.
 */
export function applyFailedLoginAttempt(
  state: CredentialLockoutState,
  now: Date
): AppliedFailedAttempt {
  const lockExpired = state.lockedUntil !== null && state.lockedUntil.getTime() <= now.getTime();
  const nextCount = lockExpired ? 1 : state.failedAttemptCount + 1;

  if (nextCount >= CREDENTIALS_LOGIN_MAX_FAILED_ATTEMPTS) {
    return {
      failedAttemptCount: nextCount,
      lockedUntil: new Date(now.getTime() + CREDENTIALS_LOGIN_LOCKOUT_MINUTES * 60 * 1000),
      lockedNow: true,
    };
  }
  return {
    failedAttemptCount: nextCount,
    lockedUntil: lockExpired ? null : state.lockedUntil,
    lockedNow: false,
  };
}

// ---------------------------------------------------------------------------
// EMAIL NORMALIZATION
// ---------------------------------------------------------------------------

/**
 * Canonical sign-in identity normalization: trim + lowercase. Matches
 * the legacy login identity exactly (the Laminas AuthAcl controller
 * lowercases the submitted email; legacy client_email is unique-by-
 * lowercase). Returns null for blank/non-email-shaped input so the
 * caller can fail uniformly without a DB roundtrip.
 */
export function normalizeCredentialsEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 255 || !email.includes('@')) return null;
  return email;
}
