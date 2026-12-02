/**
 * packages/shared/src/credentials-password-reset-tokens.ts
 *
 * S256 Path PE-3 — surface-specific token-lifecycle constants + delegates
 * for the credentials forgot/reset-password flow (scope v2 D3v2). Clones
 * the S97 account-security-tokens module shape: the byte-for-byte crypto
 * primitives live in @client/shared/crypto (S95 rule-of-three
 * consolidation); ONLY the surface-specific constants live here.
 *
 * Token rows live in the EXISTING `account_security_tokens` table under
 * the NEW kind 'credentials_password_reset' (migration 0076 ALTER — the
 * S98/S102/S103/S105/S113 enum-widening precedent). Same 1-hour expiry,
 * same hash-at-rest contract, same single-writer/single-redeemer model
 * (documented on the schema header).
 *
 * The WHOLE surface (request page, email send, reset page) is gated
 * behind the SAME `CREDENTIALS_LOGIN_ENABLED` flag as the Credentials
 * provider (PE-2) — flag off (prod at ship time) ⇒ both /auth pages 404,
 * both Server Actions refuse, zero reset emails possible. No second flag.
 *
 * Why the reset surface works for users WITHOUT a user_credentials row:
 * reset is exactly how a never-imported user MINTS their first
 * credential (the PE-4 bulk import only covers accounts that carried a
 * legacy hash; everyone else goes through forgot-password). The request
 * flow therefore keys on the `users` row, not on user_credentials.
 *
 * MUST NOT import 'server-only' (S63 codification).
 */

import {
  DEFAULT_TOKEN_BYTE_LENGTH,
  buildTokenLink,
  computeTokenExpiry,
  generateToken,
  hashToken,
  type GeneratedToken,
} from './crypto';

/**
 * The account_security_tokens.kind value for this surface. Cross-enum
 * REJECT: the reset confirm action refuses any other kind (the S113
 * email-OTP precedent — a different-kind token surfaces as the uniform
 * invalid-link failure).
 */
export const CREDENTIALS_PASSWORD_RESET_TOKEN_KIND = 'credentials_password_reset' as const;

/** 256-bit CSPRNG entropy — the S77/S95/S97 house default. */
export const CREDENTIALS_PASSWORD_RESET_TOKEN_BYTE_LENGTH = DEFAULT_TOKEN_BYTE_LENGTH;

/**
 * Expiry window in HOURS. 1 hour per the S97 user-facing security-action
 * rationale: the reset link represents fresh intent ("I just asked for
 * it"); re-requesting is cheap (5/24h per resolved user).
 */
export const CREDENTIALS_PASSWORD_RESET_TOKEN_EXPIRY_HOURS = 1;

/**
 * Per-USER request budget (keyed by the RESOLVED userId — only accounts
 * that exist consume budget; unknown emails never touch Redis). Mirrors
 * the S97 ACCOUNT_SECURITY_REQUEST_MAX_PER_DAY 5/24h shape. The per-IP
 * 10/h surface (PER_IP_CREDENTIALS_PASSWORD_RESET_REQUEST_MAX_PER_HOUR)
 * is the outer ring against distributed enumeration + mail-bombing.
 */
export const CREDENTIALS_PASSWORD_RESET_REQUEST_MAX_PER_DAY = 5;
export const CREDENTIALS_PASSWORD_RESET_REQUEST_RATE_WINDOW_HOURS = 24;

/**
 * Base URL for the token-bearing reset page. The GET render is READ-ONLY
 * (S95 email-client-prefetch defense); the POST action redeems.
 * Override via CREDENTIALS_PASSWORD_RESET_BASE_URL for local dev.
 */
export const CREDENTIALS_PASSWORD_RESET_BASE_URL_DEFAULT =
  'https://portal.example.com/auth/reset-password';

export type GeneratedCredentialsPasswordResetToken = GeneratedToken;

/** Mint a fresh reset token. Delegates to crypto `generateToken`. */
export function generateCredentialsPasswordResetToken(): GeneratedCredentialsPasswordResetToken {
  return generateToken(CREDENTIALS_PASSWORD_RESET_TOKEN_BYTE_LENGTH);
}

/**
 * Hash a plaintext reset token (SHA-256 hex — byte-for-byte the S77/S95
 * primitive, locked in by crypto.test.ts parity).
 */
export function hashCredentialsPasswordResetToken(plaintext: string): string {
  return hashToken(plaintext);
}

/** Build the canonical user-facing reset link. */
export function buildCredentialsPasswordResetLink(plaintext: string, baseUrl?: string): string {
  return buildTokenLink({
    plaintext,
    baseUrl: baseUrl ?? CREDENTIALS_PASSWORD_RESET_BASE_URL_DEFAULT,
  });
}

/** Compute expiry from an issuance moment + the canonical 1-hour window. */
export function computeCredentialsPasswordResetTokenExpiry(issuedAt: Date): Date {
  const days = CREDENTIALS_PASSWORD_RESET_TOKEN_EXPIRY_HOURS / 24;
  return computeTokenExpiry(issuedAt, days);
}
