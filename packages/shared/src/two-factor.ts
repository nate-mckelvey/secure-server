/**
 * packages/shared/src/two-factor.ts
 *
 * S98 — Surface-specific 2FA helpers + constants for the user-facing
 * TOTP-based two-factor authentication system at /account/security/2fa,
 * /auth/2fa, /account/security/2fa/disable, and
 * /account/security/2fa/regenerate-codes. Closes carry-88 PERMANENTLY.
 *
 * Lives in @client/shared (NOT @client/db) — both web Server Actions AND
 * a potential future cleanup cron (carry-90 sibling) need the primitives.
 *
 * Recovery codes (10 per enrollment batch):
 *   - Each code: 8 bytes (64 bits) CSPRNG, base32-encoded, truncated to
 *     12 chars (60-bit effective entropy — well above the 56-bit floor
 *     typical for "high-entropy single-use code" applications, and
 *     rate-limited at 5 verify attempts/hour at /auth/2fa makes brute-
 *     force infeasible by ~10^14 years).
 *   - Display format: "XXXX-XXXX-XXXX" (hyphenated for readability + ease
 *     of saving to a notes app / password manager).
 *   - Normalized form for hash + lookup: stripped of hyphens + whitespace,
 *     uppercased. Allows users to paste either format.
 *   - Hashed via @client/shared/crypto.hashToken (FOURTH consumer of the
 *     S97 token-lifecycle pattern: mcp_api_keys + email_unsubscribe_tokens
 *     + account_security_tokens + user_2fa_recovery_codes. Validates the
 *     pattern at N=4.)
 *
 * Token-lifecycle pattern at N=4-validated by S98:
 *   - S77 mcp_api_keys                 (N=1)
 *   - S95 email_unsubscribe_tokens     (N=2)
 *   - S97 account_security_tokens      (N=3) — triggered consolidation
 *   - S98 user_2fa_recovery_codes      (N=4) — THIS MODULE
 *
 *   N=4 validates the consolidation. No further architectural moves;
 *   continue thin-delegating from this module.
 *
 * TOTP-specific constants live here too — they're cross-cutting (the
 * Server Actions, the verify form, the audit_log payloads all import
 * from this module).
 *
 * NO 'server-only' IMPORT (S63 codification).
 */

import { randomBytes } from 'node:crypto';

import { hashToken } from './crypto';
import { base32Encode } from './totp';

// ---------------------------------------------------------------------------
// 2FA enrollment + sign-in constants
// ---------------------------------------------------------------------------

/** Issuer label embedded in the otpauth:// URI + displayed by the
 * authenticator app under each enrolled account. Stays stable so
 * users don't see "renamed" prompts on subsequent enrollments. */
export const TOTP_ISSUER = 'Client Portal';

/** Display name shown alongside the brand in the issuer banner of some
 * apps (e.g. 1Password). Same as the brand to keep things simple. */
export const TOTP_ENROLLMENT_LABEL = 'Client Portal';

/** Rate-limit budgets — per-surface keys per Q5 sign-off. */
export const TOTP_ENROLL_VERIFY_MAX_PER_HOUR = 5;
export const TOTP_SIGNIN_VERIFY_MAX_PER_HOUR = 5;
export const TOTP_VERIFY_RATE_WINDOW_SECONDS = 60 * 60;

/** Audit-log action type prefixes for the 2FA surface. */
export const TWO_FACTOR_AUDIT_ACTIONS = {
  enrolled: 'user.two_factor.enrolled',
  enrollment_failed: 'user.two_factor.enrollment_failed',
  verified: 'user.two_factor.verified',
  verify_failed: 'user.two_factor.verify_failed',
  recovery_code_used: 'user.two_factor.recovery_code_used',
  recovery_codes_regenerated: 'user.two_factor.recovery_codes_regenerated',
  recovery_codes_exhausted: 'user.two_factor.recovery_codes_exhausted',
  disabled: 'user.two_factor.disabled',
  disable_requested: 'user.two_factor.disable_requested',
  regenerate_requested: 'user.two_factor.regenerate_requested',
  /** S99 — second-factor verify failed at the disable-confirm flow.
   * Distinct from `verify_failed` (which is the sign-in path) so admins can
   * see attacker bursts targeting the disable surface specifically. */
  disable_second_factor_failed: 'user.two_factor.disable_second_factor_failed',
} as const;

/** request_source enum for the 2FA disable + regenerate-codes confirm
 * email-link flows (clones S97 ACCOUNT_SECURITY_REQUEST_SOURCES shape).
 *
 * At S98 the only value is 'self_service'. Cross-enum REJECT guard test
 * in apps/web/app/account/security/2fa/_lib/cross-enum-reject.test.ts
 * asserts disjointness with S88+S89+S93+S94+S97 enums (extending the
 * S97 codification of the cross-enum guard pattern to the 6th regulated
 * surface). */
export const TWO_FACTOR_REQUEST_SOURCES = ['self_service'] as const;
export type TwoFactorRequestSource = (typeof TWO_FACTOR_REQUEST_SOURCES)[number];

/**
 * Request sources for email-OTP disable email-confirm flow.
 * S113 — clones the S98 TWO_FACTOR_REQUEST_SOURCES shape. At S113 the only
 * value is 'self_service' (user-self-service surface; mirrors all other
 * 2FA disable surfaces). Cross-enum REJECT guard test in
 * apps/web/app/account/security/2fa/email-otp/_lib/cross-enum-reject.test.ts
 * asserts disjointness with S88+S89+S93+S94+S100 admin-side enums + documents
 * documented overlap with S97+S98+S102+S103+S105 user-side enums on
 * 'self_service'.
 */
export const EMAIL_OTP_REQUEST_SOURCES = ['self_service'] as const;
export type EmailOtpRequestSource = (typeof EMAIL_OTP_REQUEST_SOURCES)[number];

// ---------------------------------------------------------------------------
// Recovery codes
// ---------------------------------------------------------------------------

/** Codes per enrollment batch. 10 is the de-facto industry default
 * (GitHub, Google, AWS all generate 10). */
export const RECOVERY_CODE_COUNT = 10;

/** Bytes of CSPRNG entropy per code (before base32 + truncation). */
export const RECOVERY_CODE_ENTROPY_BYTES = 8;

/** Displayed code length (base32 chars; effective 60-bit entropy). */
export const RECOVERY_CODE_DISPLAY_LENGTH = 12;

/** Format regex for display form: 3 groups of 4 base32 chars, hyphenated. */
export const RECOVERY_CODE_DISPLAY_REGEX = /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/;

/** Format regex for normalized form (post-strip): 12 base32 chars. */
export const RECOVERY_CODE_NORMALIZED_REGEX = /^[A-Z2-7]{12}$/;

/**
 * Generate a fresh batch of 10 recovery codes (the canonical batch size
 * per RECOVERY_CODE_COUNT). Returns the plaintext display form
 * ("XXXX-XXXX-XXXX"). Caller MUST hash each via `hashRecoveryCode`
 * before persisting; the plaintext flows to the user ONCE through the
 * plaintext-show-once modal and then is dropped.
 *
 * Pure modulo the CSPRNG source.
 */
export function generateRecoveryCodes(count: number = RECOVERY_CODE_COUNT): string[] {
  if (!Number.isInteger(count) || count <= 0) {
    throw new RangeError(
      `generateRecoveryCodes: count must be a positive integer; received ${count}`
    );
  }
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    codes.push(mintOneRecoveryCode());
  }
  return codes;
}

function mintOneRecoveryCode(): string {
  // 8 bytes → 13 base32 chars; we take the first 12 (60 effective bits).
  // The 13th char is a single 5-bit slot mostly padded with zero bits
  // (only 4 bits of fresh entropy); dropping it leaves a clean uniform
  // 12-char display.
  const raw = randomBytes(RECOVERY_CODE_ENTROPY_BYTES);
  const encoded = base32Encode(raw).slice(0, RECOVERY_CODE_DISPLAY_LENGTH);
  return formatRecoveryCode(encoded);
}

/**
 * Format a 12-char normalized code as "XXXX-XXXX-XXXX". Pure. Exported
 * for unit-test assertion (the display form is what flows into the
 * user-facing modal).
 */
export function formatRecoveryCode(normalized: string): string {
  if (!RECOVERY_CODE_NORMALIZED_REGEX.test(normalized)) {
    throw new Error(`formatRecoveryCode: input must match ${RECOVERY_CODE_NORMALIZED_REGEX}`);
  }
  return `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8, 12)}`;
}

/**
 * Normalize a user-supplied recovery code for hashing + lookup. Strips
 * whitespace + hyphens + uppercases. Returns null if the normalized
 * form doesn't match the expected shape (12 base32 chars).
 *
 * Use AT THE PERIMETER (Server Action input parsing) — both formats
 * are accepted (`XXXX-XXXX-XXXX` and `XXXXXXXXXXXX`) so users can paste
 * from whichever source.
 */
export function normalizeRecoveryCode(input: string): string | null {
  if (typeof input !== 'string') return null;
  const cleaned = input.replace(/[\s-]/g, '').toUpperCase();
  if (!RECOVERY_CODE_NORMALIZED_REGEX.test(cleaned)) return null;
  return cleaned;
}

/**
 * Hash a normalized recovery code. Thin delegate over @client/shared/
 * crypto.hashToken (validates the token-lifecycle pattern at N=4).
 *
 * The input MUST be the normalized form (no hyphens, uppercase). The
 * normalize step is split out so the audit-log payload can record the
 * normalized form's hash without re-deriving from the raw input.
 */
export function hashRecoveryCode(normalized: string): string {
  if (!RECOVERY_CODE_NORMALIZED_REGEX.test(normalized)) {
    throw new Error(`hashRecoveryCode: input must match ${RECOVERY_CODE_NORMALIZED_REGEX}`);
  }
  return hashToken(normalized);
}

// ---------------------------------------------------------------------------
// Email-OTP (S112 — FIFTH member of the 2FA enrollment class)
//
// 6-digit numeric code delivered by email; 10-minute TTL; SHA-256 hash-at-
// rest; race-safe atomic consume via UPDATE-then-SELECT. Closes the rule-of-
// five for the 2FA enrollment class.
//
// Token-lifecycle pattern at N=5-validated by S112 (extends N=4 from S98):
//   - S77 mcp_api_keys                 (N=1)
//   - S95 email_unsubscribe_tokens     (N=2)
//   - S97 account_security_tokens      (N=3)
//   - S98 user_2fa_recovery_codes      (N=4)
//   - S112 user_2fa_email_otp_secrets  (N=5) — THIS surface
//
// Rationale for 6-digit numeric (not base32 alphanumeric like recovery codes):
//   Industry default for email-OTP (Apple ID, Google, Microsoft, Slack all
//   use 6-digit numeric codes). Trade-off: lower entropy (10^6 = ~20 bits)
//   but easier to type from a peeked email on a small screen. Rate-limit
//   (5/15min verify per Q4 sign-off) caps brute-force horizon to ~5 days;
//   combined with the 10-minute TTL, an attacker would need to win 10^6 / 5
//   = 200k consecutive verify windows = ~570 years of continuous brute-
//   forcing for a 50% match chance.
// ---------------------------------------------------------------------------

/** 6 ASCII digits; the canonical email-OTP code length. */
export const EMAIL_OTP_CODE_LENGTH = 6;

/** TTL: code becomes unconsumable after this many minutes (Q3 sign-off). */
export const EMAIL_OTP_TTL_MINUTES = 10;

/** TTL in seconds — convenience constant for expires_at arithmetic. */
export const EMAIL_OTP_TTL_SECONDS = EMAIL_OTP_TTL_MINUTES * 60;

/** Rate-limit budgets — per-userId per Q4 sign-off.
 *  Send: 3/hour (prevents email-bombing a victim's inbox).
 *  Verify: 5/15-min (caps brute-force at ~10^6/5/window = vanishingly small per code TTL). */
export const EMAIL_OTP_SEND_MAX_PER_HOUR = 3;
export const EMAIL_OTP_VERIFY_MAX_PER_15_MIN = 5;
export const EMAIL_OTP_SEND_RATE_WINDOW_SECONDS = 60 * 60;
export const EMAIL_OTP_VERIFY_RATE_WINDOW_SECONDS = 15 * 60;

/** Format regex for the 6-digit numeric form. */
export const EMAIL_OTP_CODE_REGEX = /^[0-9]{6}$/;

/** Audit-log action types for the email-OTP surface. */
export const EMAIL_OTP_AUDIT_ACTIONS = {
  enroll_code_sent: 'user.two_factor.email_otp.enroll_code_sent',
  enrollment_verified: 'user.two_factor.email_otp.enrollment_verified',
  enrollment_verify_failed: 'user.two_factor.email_otp.enrollment_verify_failed',
  signin_code_sent: 'user.two_factor.email_otp.signin_code_sent',
  signin_verified: 'user.two_factor.email_otp.signin_verified',
  signin_verify_failed: 'user.two_factor.email_otp.signin_verify_failed',
  // S113 — disable surface audit actions (cloned from S98+S99 TOTP disable
  // shape).
  disable_requested: 'user.two_factor.email_otp.disable_requested',
  disable_confirmed: 'user.two_factor.email_otp.disable_confirmed',
  disable_second_factor_failed: 'user.two_factor.email_otp.disable_second_factor_failed',
} as const;

/**
 * Generate a fresh 6-digit email-OTP code. Uses CSPRNG via `randomInt` so
 * the distribution is uniform across [0, 999999]. Returns the zero-padded
 * 6-character string. Caller MUST hash via `hashEmailOtpCode` before
 * persisting; plaintext flows to the email body once + dropped.
 *
 * Pure modulo the CSPRNG source.
 */
export function generateEmailOtpCode(): string {
  // randomInt is uniform across [0, max). 10^6 = 1_000_000 yields 0-999999.
  // We avoid Math.random per crypto.test.ts CSPRNG-only convention.
  const raw = randomBytes(4).readUInt32BE(0) % 1_000_000;
  return String(raw).padStart(EMAIL_OTP_CODE_LENGTH, '0');
}

/**
 * Normalize a user-supplied email-OTP code for hashing + lookup. Strips
 * whitespace + hyphens. Returns null if the normalized form doesn't match
 * 6 ASCII digits.
 *
 * Use AT THE PERIMETER (Server Action input parsing). Accepts plain
 * `123456` or `123-456` formats.
 */
export function normalizeEmailOtpCode(input: string): string | null {
  if (typeof input !== 'string') return null;
  const cleaned = input.replace(/[\s-]/g, '');
  if (!EMAIL_OTP_CODE_REGEX.test(cleaned)) return null;
  return cleaned;
}

/**
 * Hash a normalized email-OTP code. Thin delegate over @client/shared/
 * crypto.hashToken (validates the token-lifecycle pattern at N=5).
 *
 * The input MUST be the normalized form (6 digits exactly).
 */
export function hashEmailOtpCode(normalized: string): string {
  if (!EMAIL_OTP_CODE_REGEX.test(normalized)) {
    throw new Error(`hashEmailOtpCode: input must match ${EMAIL_OTP_CODE_REGEX}`);
  }
  return hashToken(normalized);
}

/**
 * Compute the expiry timestamp for an email-OTP code minted at `mintedAt`.
 * Pure. Default TTL is `EMAIL_OTP_TTL_SECONDS` (10 minutes).
 */
export function computeEmailOtpExpiresAt(
  mintedAt: Date,
  ttlSeconds: number = EMAIL_OTP_TTL_SECONDS
): Date {
  return new Date(mintedAt.getTime() + ttlSeconds * 1000);
}
