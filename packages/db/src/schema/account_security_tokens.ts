/**
 * packages/db/src/schema/account_security_tokens.ts
 *
 * P15-65f-user-facing-force-reauth / S97 — User-facing self-service
 * force-reauthentication token-bearing surface backing the
 * /account/security/confirm?token=<plaintext> page. Closes carry-68
 * PERMANENTLY.
 *
 * Token-lifecycle clone-from (rule-of-three TRIGGERED at S97):
 *   - S77 mcp_api_keys             (N=1; jwt_hash VARCHAR(128))
 *   - S95 email_unsubscribe_tokens (N=2; token_hash VARCHAR(64))
 *   - S97 account_security_tokens  (N=3; token_hash VARCHAR(64)) — THIS FILE
 *
 *   N=3 hits the rule-of-three trigger codified at S95 — crypto primitives
 *   consolidated into @client/shared/crypto.ts in the same S97 PR.
 *
 * Hash-at-rest contract:
 *   - Plaintext token (256-bit CSPRNG via @client/shared/crypto
 *     `generateToken(32)`) is minted inside
 *     `requestSelfServiceForceReauthAction` Server Action.
 *   - The plaintext flows EXACTLY twice: into the email body verbatim
 *     (the canonical confirm link
 *     `https://portal.example.com/account/security/confirm?token=<plaintext>`)
 *     AND into a single Resend send. After the wrapper returns the
 *     plaintext is dropped — never logged, never persisted to audit_log,
 *     never forwarded as a Resend tag.
 *   - `token_hash` stores SHA-256 hex (64 chars). Page-side lookup
 *     hashes the URL-supplied plaintext via @client/shared/crypto
 *     `hashToken` (byte-for-byte identical to the prior S77 + S95 inline
 *     primitives, locked in by the parity test in crypto.test.ts).
 *   - UNIQUE index on `token_hash` makes lookup O(1) and rejects duplicate
 *     hashes (vanishingly improbable with 256-bit CSPRNG but defense-in-
 *     depth).
 *
 * Tenant model (per data-model-reference §0001_auth_adapter):
 *   TenantScoped user — tokens belong to the requesting user account.
 *   NO tenant_id column (user-scoped tables key on user_id directly per
 *   the user_sessions / accounts / agent_auth_keys precedent). The eslint
 *   require-tenant-scope rule's `user` scope handler accepts
 *   `<var>.userId` for query forms; every SELECT/UPDATE on this table
 *   runs through `adminScopedQuery()` because the URL-supplied token
 *   doesn't carry session context — the user_id is resolved FROM the
 *   token row itself at redeem time.
 *
 * FK contract:
 *   `user_id` → users(id) ON DELETE CASCADE ON UPDATE CASCADE. Hard-
 *   deleting a user (rare; legal-hold expiry) cascades-delete their
 *   account-security tokens — no orphan rows possible.
 *
 * Token expiry window:
 *   1 HOUR (vs S95's 90 days for unsubscribe tokens). The contrast is
 *   deliberate — account-security tokens represent fresh user intent
 *   (the user just clicked Confirm at the request page). If they don't
 *   confirm via email within an hour, the typical UX is "I changed my
 *   mind, never mind." Re-triggering is cheap (the rate-limit allows
 *   5/24h per userId). Marketing opt-outs (S95) deserve longer windows
 *   because users come back to old emails weeks later; security actions
 *   do not.
 *
 * kind ENUM:
 *   At S97 the only value is 'self_service_force_reauth'. Future
 *   security-action surfaces (2FA enrollment confirm, recovery-code
 *   generation confirm, email-change confirm) extend the enum via a
 *   follow-on migration paired with a corresponding Server Action.
 *
 * request_source ENUM:
 *   At S97 the only value is 'self_service' because the only surface
 *   wired is /account/security (user-self-service). The enum is shaped
 *   to accept future values ('ops_assisted' for an admin tool that
 *   triggers the user-facing flow on behalf of a user, 'suspected_compromise'
 *   for a future "report breach" form) but the cross-enum REJECT guard in
 *   the action's input coercion only accepts 'self_service' at S97.
 *
 * Single-writer / single-redeemer contract:
 *   - INSERT path: ONLY `requestSelfServiceForceReauthAction` at
 *     apps/web/app/account/security/actions.ts.
 *   - UPDATE (redeem) path: ONLY `confirmSelfServiceForceReauthAction`
 *     at apps/web/app/account/security/confirm/actions.ts.
 *   - SELECT path: the GET-confirm page loader at
 *     apps/web/lib/account-security-token-loader.ts (read-only;
 *     email-client-prefetch defense per S95 Q1 codification).
 *
 * S256 PE-3 — kind='credentials_password_reset' (the forgot/reset-password
 * surface; whole flow gated behind CREDENTIALS_LOGIN_ENABLED) has its own
 * single-writer / single-redeemer contract:
 *   - INSERT path: ONLY `requestCredentialsPasswordResetAction` at
 *     apps/web/app/auth/forgot-password/actions.ts.
 *   - UPDATE (redeem) path: ONLY `resetCredentialsPasswordAction` at
 *     apps/web/app/auth/reset-password/actions.ts — which ALSO
 *     soft-invalidates (expires_at = now) every OTHER outstanding
 *     credentials_password_reset row for the user on success, via
 *     `expireOutstandingAccountSecurityTokensForUser`.
 *   - SELECT path: the GET reset-page loader at
 *     apps/web/lib/credentials-password-reset-token-loader.ts (read-only;
 *     same prefetch defense; collapses wrong-kind to the uniform
 *     invalid outcome).
 */

import {
  mysqlTable,
  bigint,
  varchar,
  mysqlEnum,
  datetime,
  index,
  uniqueIndex,
} from 'drizzle-orm/mysql-core';

import { users } from './users';

// User-initiated security-action token kinds backed by the same
// account_security_tokens row shape (1-hour expiry, hash-at-rest,
// IP-truncation-at-persistence). MUST stay in sync with the SQL ENUM on
// `account_security_tokens.kind`. Cross-class cross-enum REJECT codified
// per surface (S97 force-reauth + S98 2FA disable / regenerate + S102
// webauthn per-credential / full + S103 trusted-device per-device / all +
// S105 push per-subscription / full).
//
// Migration history:
//   - S97 added 'self_service_force_reauth'                              (0028)
//   - S98 added 'two_factor_disable' + 'two_factor_regenerate_codes'     (0029)
//   - S102 added 'webauthn_disable_credential' + 'webauthn_disable_full' (0030 ALTER)
//   - S103 added 'trusted_device_untrust' + 'trusted_device_untrust_all' (0031 ALTER)
//   - S105 added 'push_disable_subscription' + 'push_disable_full'       (0032 ALTER)
//   - S113 added 'email_otp_disable'                                     (0035 ALTER)
//   - S256 added 'credentials_password_reset'                            (0076 ALTER)
export const accountSecurityTokenKinds = [
  'self_service_force_reauth',
  'two_factor_disable',
  'two_factor_regenerate_codes',
  'webauthn_disable_credential',
  'webauthn_disable_full',
  'trusted_device_untrust',
  'trusted_device_untrust_all',
  'push_disable_subscription',
  'push_disable_full',
  'email_otp_disable',
  'credentials_password_reset',
] as const;
export type AccountSecurityTokenKind = (typeof accountSecurityTokenKinds)[number];

export const accountSecurityRequestSources = ['self_service'] as const;
export type AccountSecurityRequestSource = (typeof accountSecurityRequestSources)[number];

/**
 * @TenantScoped user
 */
export const accountSecurityTokens = mysqlTable(
  'account_security_tokens',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    // SHA-256 hex digest of the plaintext token (64 chars). UNIQUE for O(1)
    // lookup. The plaintext is NEVER persisted.
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),

    // FK to users(id) — ON DELETE CASCADE in the migration. Hard-deleting
    // the user removes any in-flight security-action tokens.
    userId: bigint('user_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),

    // kind ENUM — at S97 only 'self_service_force_reauth' is supported.
    kind: mysqlEnum('kind', accountSecurityTokenKinds).notNull(),

    // request_source ENUM — at S97 only 'self_service' is supported.
    // Cross-enum REJECT guard in the action input coercion.
    requestSource: mysqlEnum('request_source', accountSecurityRequestSources).notNull(),

    // REQUEST-time client IP (truncated /16 IPv4 or /48 IPv6).
    requestedIp: varchar('requested_ip', { length: 45 }),

    issuedAt: datetime('issued_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
    expiresAt: datetime('expires_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),

    redeemedAt: datetime('redeemed_at', { mode: 'date', fsp: 3 }),

    // REDEEM-time client IP (distinct from requestedIp — user may confirm
    // from a different device than they requested from).
    redeemedIp: varchar('redeemed_ip', { length: 45 }),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
  },
  (t) => ({
    tokenHashUniq: uniqueIndex('account_security_tokens_token_hash_uniq').on(t.tokenHash),
    userKindIdx: index('account_security_tokens_user_kind_idx').on(t.userId, t.kind),
    expiresAtIdx: index('account_security_tokens_expires_at_idx').on(t.expiresAt),
  })
);

export type AccountSecurityToken = typeof accountSecurityTokens.$inferSelect;
export type NewAccountSecurityToken = typeof accountSecurityTokens.$inferInsert;
