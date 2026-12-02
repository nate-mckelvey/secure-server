/**
 * packages/shared/src/account-security-tokens.ts
 *
 * P15-65f-user-facing-force-reauth / S97 — Surface-specific token-lifecycle
 * primitives for the user-facing self-service force-reauthentication confirm
 * surface at /account/security/confirm?token=<plaintext>. Closes carry-68
 * PERMANENTLY.
 *
 * Token-lifecycle pattern at N=3-validated by S97 — this module + the S77
 * mcp_api_keys consumer + the S95 email_unsubscribe_tokens consumer all
 * delegate to the canonical @client/shared/crypto primitives. The
 * SURFACE-SPECIFIC constants live here (kind/source enums, expiry hours,
 * base URL); the byte-for-byte primitives live in crypto.ts where the
 * parity test locks them in.
 *
 * Lives in @client/shared (NOT @client/db) for the same reason S95's
 * email-unsubscribe-tokens module does: both producers (apps/web Server
 * Actions) AND a potential future cron consumer (apps/scheduler cleanup
 * job) need to import the primitives. No DB import is required at this
 * layer — the schema-adjacent helper lives at packages/db/src/account-
 * security-tokens.ts.
 *
 * MUST NOT import 'server-only' (S63 codification).
 *
 * Why a 1-hour expiry (vs S95's 90 days):
 *   Account-security actions represent FRESH user intent — the user just
 *   clicked Confirm at /account/security. If they don't click the email
 *   link within an hour, the most likely UX is "I changed my mind." The
 *   per-userId rate-limit (5/24h) makes re-triggering cheap. Contrast
 *   with marketing opt-outs (S95 unsubscribe), where users come back to
 *   old emails weeks later.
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
 * Token entropy budget. 32 bytes = 256-bit CSPRNG entropy. Matches S77 +
 * S95 + the @client/shared/crypto default. Tune via the constant in crypto.ts
 * rather than ad-hoc.
 */
export const ACCOUNT_SECURITY_TOKEN_BYTE_LENGTH = DEFAULT_TOKEN_BYTE_LENGTH;

/**
 * Expiry window in HOURS (note: hours, not days). 1 hour is the canonical
 * value at S97 per the user-facing security-action expiry rationale (see
 * file header). Tune via this constant.
 */
export const ACCOUNT_SECURITY_TOKEN_EXPIRY_HOURS = 1;

/**
 * Per-userId rate-limit threshold for `requestSelfServiceForceReauthAction`.
 * 5 requests per 24h matches typical security-action throttling (Stripe API
 * key creation, GitHub OAuth scope updates). Codified as a named constant
 * for the rate-limit primitive at
 * apps/web/lib/rate-limit/force-reauth-rate-limit.ts.
 */
export const ACCOUNT_SECURITY_REQUEST_MAX_PER_DAY = 5;
export const ACCOUNT_SECURITY_REQUEST_RATE_WINDOW_HOURS = 24;

/**
 * Supported kinds.
 *   - S97:  'self_service_force_reauth'      — sign-me-out-of-other-sessions
 *   - S98:  'two_factor_disable'             — disable 2FA at /account/security/2fa/disable
 *   - S98:  'two_factor_regenerate_codes'    — rotate recovery codes
 *   - S102: 'webauthn_disable_credential'    — per-credential webauthn remove
 *                                              (S103 retrofitted from type-to-
 *                                              confirm to email-confirm shape)
 *   - S102: 'webauthn_disable_full'          — last-webauthn-credential remove
 *                                              when no TOTP enrolled (triggers
 *                                              session_version_bumped_at bump)
 *   - S103: 'trusted_device_untrust'         — per-device untrust at
 *                                              /account/security/2fa/trusted-devices/[deviceId]
 *   - S103: 'trusted_device_untrust_all'     — panic-button untrust-all at
 *                                              /account/security/2fa/trusted-devices/untrust-all
 *
 * MUST stay in sync with the `kind` ENUM on the `account_security_tokens`
 * table in packages/db/src/schema. Drift would surface as a runtime
 * ER_DATA_TRUNCATED on INSERT.
 */
export const ACCOUNT_SECURITY_TOKEN_KINDS = [
  'self_service_force_reauth',
  'two_factor_disable',
  'two_factor_regenerate_codes',
  'webauthn_disable_credential',
  'webauthn_disable_full',
  'trusted_device_untrust',
  'trusted_device_untrust_all',
] as const;
export type AccountSecurityTokenKindShared = (typeof ACCOUNT_SECURITY_TOKEN_KINDS)[number];

/**
 * Supported request sources at S97 — ONLY 'self_service'. The enum is shaped
 * to accept future values ('ops_assisted' for an admin tool that triggers
 * the user-facing flow on behalf of a user, 'suspected_compromise' for a
 * future "report breach" form) but the action's cross-enum REJECT guard
 * only accepts 'self_service' at S97.
 *
 * Distinct from S93's REAUTH_REQUEST_SOURCES — the admin-side enum is
 * {security_incident, suspected_compromise, ops_request, user_request,
 * internal_offboarding} which carries auditor/forensic framing. S97 uses
 * a NEW enum because the user-self-service shape is operationally distinct
 * (the actor IS the subject, not an admin recording an off-channel event).
 *
 * Cross-enum REJECT guard test in S97 asserts that a valid S93 value
 * (e.g. 'security_incident') is REJECTED by the S97 action's coercer.
 */
export const ACCOUNT_SECURITY_REQUEST_SOURCES = ['self_service'] as const;
export type AccountSecurityRequestSourceShared = (typeof ACCOUNT_SECURITY_REQUEST_SOURCES)[number];

/**
 * Base URL for the /account/security/confirm page. Lives here so both
 * the request-time email-body builder (which embeds the link) + the
 * page-side absolute URL generator agree.
 *
 * Override via ACCOUNT_SECURITY_CONFIRM_BASE_URL env var for local dev /
 * staging.
 */
export const ACCOUNT_SECURITY_CONFIRM_BASE_URL_DEFAULT =
  'https://portal.example.com/account/security/confirm';

export type GeneratedAccountSecurityToken = GeneratedToken;

/**
 * Mint a fresh account-security-action token. Delegates to crypto
 * `generateToken`.
 */
export function generateAccountSecurityToken(): GeneratedAccountSecurityToken {
  return generateToken(ACCOUNT_SECURITY_TOKEN_BYTE_LENGTH);
}

/**
 * Hash a plaintext account-security-action token. Delegates to crypto
 * `hashToken`. Byte-for-byte identical to S77 + S95 inline primitives
 * (locked in by the crypto.test.ts parity test).
 */
export function hashAccountSecurityToken(plaintext: string): string {
  return hashToken(plaintext);
}

/**
 * Build the canonical user-facing confirm link. Delegates to
 * `buildTokenLink` with the account-security-specific base URL default.
 */
export function buildAccountSecurityConfirmLink(plaintext: string, baseUrl?: string): string {
  return buildTokenLink({
    plaintext,
    baseUrl: baseUrl ?? ACCOUNT_SECURITY_CONFIRM_BASE_URL_DEFAULT,
  });
}

/**
 * Compute the expiry timestamp from an issuance moment + the canonical
 * 1-hour window. Delegates to `computeTokenExpiry` (which takes DAYS) —
 * we convert hours to fractional days here so the underlying primitive
 * stays day-oriented for the email-unsubscribe use case.
 */
export function computeAccountSecurityTokenExpiry(issuedAt: Date): Date {
  const days = ACCOUNT_SECURITY_TOKEN_EXPIRY_HOURS / 24;
  return computeTokenExpiry(issuedAt, days);
}
