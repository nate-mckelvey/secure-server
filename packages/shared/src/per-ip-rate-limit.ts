/**
 * packages/shared/src/per-ip-rate-limit.ts
 *
 * S99 — Per-IP rate-limit budgets for the user-facing token-bearing
 * Server Actions. SECOND defense layer over the existing per-userId
 * rate-limit primitive at apps/web/lib/rate-limit/per-key.ts.
 *
 * Distinct threat model from per-userId:
 *   - Per-userId defends against a SIGNED-IN user hammering their own
 *     surface (typos, browser refresh storms). Per-userId has no traction
 *     against a distributed attacker rotating session cookies + grabbing
 *     many tokens from many accounts.
 *   - Per-IP defends against a distributed attacker by ratelimiting at
 *     the /16-CIDR (IPv4) or /48-CIDR (IPv6) granularity supplied by
 *     `truncateClientIp`. The truncation prevents trivial single-IP
 *     bypass via NAT rotation while preserving fail-open semantics when
 *     the x-forwarded-for header is absent or malformed.
 *
 * Budgets per S99 Q2 sign-off (calibrated inversely to destructive blast):
 *   - /account/security/confirm: 20/hour — bumps users.session_version_
 *     bumped_at; force-reauths every OTHER session of the user; tighter.
 *   - /auth/2fa verify: 30/hour — legitimate users may retry on typos but
 *     successful brute-force lets the attacker actually sign in; defensive.
 *   - /account/security/2fa/disable/confirm: 10/hour — rare action that
 *     touches 2FA enrollment directly; tight.
 *   - /account/security/2fa/regenerate-codes/confirm: 10/hour — same.
 *
 * Window per Q2: 1 hour (3600s) uniform across all 5 surfaces.
 *
 * Fail-open posture per Q1: ALL 5 fail-open on Redis-dormant. Inherits
 * the S97 codification (user-facing availability beats throttling on
 * infrastructure outage; the absolute defense is the per-userId rate-
 * limit + Turnstile + email-confirm chain, NOT the per-IP outer ring).
 *
 * NO 'server-only' import (S63 codification).
 */

/** Window size in seconds for all per-IP rate-limit consumers. */
export const PER_IP_RATE_LIMIT_WINDOW_SECONDS = 60 * 60;

/** /account/security/confirm POST per-IP budget (S97 force-reauth confirm). */
export const PER_IP_FORCE_REAUTH_CONFIRM_MAX_PER_HOUR = 20;

/** /auth/2fa POST verify per-IP budget (sign-in stepped-up auth). */
export const PER_IP_TOTP_SIGNIN_VERIFY_MAX_PER_HOUR = 30;

/** /account/security/2fa/disable/confirm POST per-IP budget (S98 disable). */
export const PER_IP_TOTP_DISABLE_CONFIRM_MAX_PER_HOUR = 10;

/** /account/security/2fa/regenerate-codes/confirm POST per-IP budget. */
export const PER_IP_TOTP_REGENERATE_CONFIRM_MAX_PER_HOUR = 10;

/** /account/security/2fa/email-otp/disable/confirm POST per-IP budget (S113). */
export const PER_IP_EMAIL_OTP_DISABLE_CONFIRM_MAX_PER_HOUR = 10;

/**
 * /auth/signin email+password POST per-IP budget (S255 Path PE-2). The
 * Credentials-provider authorize() outer ring (the provider itself is
 * DORMANT behind CREDENTIALS_LOGIN_ENABLED). Symmetric with
 * totp_signin_verify (30/h) — same threat class: successful brute-force
 * means the attacker actually signs in. The per-credential failed-attempt
 * counter + time-based lockout is the inner per-account defense; this
 * per-IP ring is the distributed-attacker / credential-stuffing guard.
 */
export const PER_IP_CREDENTIALS_SIGNIN_MAX_PER_HOUR = 30;

/**
 * /auth/forgot-password request POST per-IP budget (S256 Path PE-3).
 * Public pre-auth surface (the form takes only an email). 10/h — the
 * tight disable-confirm class: a legitimate user needs 1-2 submissions;
 * an enumeration or mail-bomb run from one /16 dies at 10. The
 * per-RESOLVED-user 5/24h budget is the inner ring; on either limit the
 * action SILENT-DROPS behind the constant response (enumeration-safe —
 * a limited attacker sees exactly what a successful requester sees).
 */
export const PER_IP_CREDENTIALS_PASSWORD_RESET_REQUEST_MAX_PER_HOUR = 10;

/**
 * /auth/reset-password POST (token redeem + password set) per-IP budget
 * (S256 Path PE-3). Symmetric with totp_disable_confirm /
 * email_otp_disable_confirm (10/h — the token-bearing confirm class):
 * the token is 256-bit CSPRNG so guessing is hopeless; the budget guards
 * the bcrypt hashing + redeem write path from scripted hammering.
 */
export const PER_IP_CREDENTIALS_PASSWORD_RESET_CONFIRM_MAX_PER_HOUR = 10;

/**
 * /admin/users/[userId] founder-gated set-password POST per-IP budget (S299
 * — the TEAM SET-PASSWORD path). The action is already behind requireFounder
 * (the strongest gate), so this is defense-in-depth: it caps the blast of a
 * HIJACKED admin session bulk-rewriting the team's passwords. 20/h tolerates
 * a founder provisioning/rotating passwords for a small team in one sitting
 * (+ typo retries) while shutting down a scripted abuse loop. Fail-open like
 * every per-IP surface (REDIS_URL unset ⇒ allow; requireFounder is the
 * absolute control). NOT a guessing oracle — set-password WRITES, it doesn't
 * verify — so the budget guards the bcrypt-hash + write path, not a brute
 * force.
 */
export const PER_IP_ADMIN_SET_PASSWORD_MAX_PER_HOUR = 20;

/**
 * Canonical Redis key prefixes for the per-IP consumers. The full key
 * is `${PREFIX}${truncatedIp}` where `truncatedIp` comes from
 * `truncateClientIp` (/16 IPv4 or /48 IPv6). Distinct prefixes prevent
 * cross-poisoning between surfaces (S99 RATE-LIMIT KEY COLLISION footgun).
 * Extended S113 with email_otp_disable_confirm; S255 with credentials_signin; S256 with the two
 * credentials_password_reset surfaces (request + confirm).
 */
export const PER_IP_RATE_LIMIT_KEY_PREFIXES = {
  force_reauth_confirm: 'per_ip_force_reauth_confirm:rate:',
  totp_signin_verify: 'per_ip_totp_signin_verify:rate:',
  totp_disable_confirm: 'per_ip_totp_disable_confirm:rate:',
  totp_regenerate_confirm: 'per_ip_totp_regenerate_confirm:rate:',
  email_otp_disable_confirm: 'per_ip_email_otp_disable_confirm:rate:',
  admin_set_password: 'per_ip_admin_set_password:rate:',
  credentials_signin: 'per_ip_credentials_signin:rate:',
  credentials_password_reset_request: 'per_ip_credentials_password_reset_request:rate:',
  credentials_password_reset_confirm: 'per_ip_credentials_password_reset_confirm:rate:',
} as const;

export type PerIpRateLimitSurface = keyof typeof PER_IP_RATE_LIMIT_KEY_PREFIXES;
