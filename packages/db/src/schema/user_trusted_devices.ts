/**
 * packages/db/src/schema/user_trusted_devices.ts
 *
 * Path-AF-trusted-device-list / S103 — Trusted-device registry for the
 * user-facing 30-day 2FA-friction-reduction surface. THIRD member of the
 * S98 2FA enrollment class (rule-of-three CONFIRMED at N=3 after TOTP S98 +
 * WebAuthn S102 + Trusted-device S103).
 *
 * Trust model — a user who has successfully completed a 2FA verify can
 * opt-in via a sign-in-form checkbox to trust the current device for 30
 * days. The CSPRNG token is hashed at rest (token_hash); the plaintext is
 * carried only inside an HTTP-only signed cookie (HMAC-protected) on the
 * device. The trust cookie is exactly as strong as the 2FA factor that
 * minted it.
 *
 * Storage shape (load-bearing per S103 codification):
 *   token_hash         VARCHAR(64) NOT NULL UNIQUE — SHA-256 hex of plaintext
 *                                                    (lookup key at middleware
 *                                                    bypass-route).
 *   device_name        VARCHAR(100) NOT NULL       — user-supplied label
 *                                                    (default = user_agent_label
 *                                                    when omitted).
 *   user_agent_label   VARCHAR(100) NOT NULL       — deterministic browser/OS
 *                                                    label parsed via
 *                                                    parseUserAgentLabel().
 *   truncated_ip       VARCHAR(45) NULL            — IPv4 /16 or IPv6 /48
 *                                                    (S95 truncation-at-
 *                                                    persistence pattern).
 *   trusted_at         DATETIME(3) NOT NULL        — issuance moment.
 *   last_used_at       DATETIME(3) NULL            — ratcheted on each cookie-
 *                                                    presented bypass.
 *   expires_at         DATETIME(3) NOT NULL        — trusted_at + 30 days.
 *   disabled_at        DATETIME(3) NULL            — soft-delete via untrust.
 *
 * Active-row predicate (LOAD-BEARING — codified S103 footgun):
 *   disabled_at IS NULL AND expires_at > NOW()
 *
 * Lifecycle:
 *   - INSERT: at /auth/2fa verify-success OR /account/security/2fa/webauthn
 *     verify-at-signin-success, when trust_device=true on the form.
 *   - UPDATE last_used_at: middleware bypass route on each verified cookie hit.
 *   - UPDATE disabled_at: per-device untrust via the S95 GET-confirm + POST-
 *     redeem token-bearing flow at /account/security/2fa/trusted-devices/
 *     [deviceId]/confirm.
 *   - DELETE (hard): GDPR cascade effect #6 (S103 — 7→8 ACTIVE effects),
 *     admin force-disable 2FA (S103 — extends to 6-step atomic UPDATE),
 *     untrust-all panic button via the same S95 GET-confirm + POST-redeem
 *     shape, S99 confirmDisableTwoFactorAction full-disable path (extended
 *     at S103 to also clear trusted devices — codifies "all-methods-cleared"
 *     at N=3).
 *
 * Tenant model:
 *   Tenant-scoped to the user. NO tenant_id column. All access through
 *   adminScopedQuery (the URL-borne cookie doesn't carry session context;
 *   the user_id is resolved FROM the row at lookup time).
 *
 * FK contract:
 *   user_id → users(id) ON DELETE CASCADE ON UPDATE CASCADE.
 *
 * Index strategy:
 *   - UNIQUE on token_hash for the O(1) middleware bypass-route lookup.
 *   - Composite (user_id, disabled_at, expires_at) for the active-list query
 *     at /account/security/2fa/trusted-devices.
 */

import { mysqlTable, bigint, varchar, datetime, index, uniqueIndex } from 'drizzle-orm/mysql-core';

import { users } from './users';

/**
 * @TenantScoped user
 */
export const userTrustedDevices = mysqlTable(
  'user_trusted_devices',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    userId: bigint('user_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),

    tokenHash: varchar('token_hash', { length: 64 }).notNull(),

    deviceName: varchar('device_name', { length: 100 }).notNull(),
    userAgentLabel: varchar('user_agent_label', { length: 100 }).notNull(),
    truncatedIp: varchar('truncated_ip', { length: 45 }),

    trustedAt: datetime('trusted_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
    lastUsedAt: datetime('last_used_at', { mode: 'date', fsp: 3 }),
    expiresAt: datetime('expires_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
    disabledAt: datetime('disabled_at', { mode: 'date', fsp: 3 }),
  },
  (t) => ({
    tokenHashUniq: uniqueIndex('user_trusted_devices_token_hash_uniq').on(t.tokenHash),
    userActiveIdx: index('user_trusted_devices_user_active_idx').on(
      t.userId,
      t.disabledAt,
      t.expiresAt
    ),
  })
);

export type UserTrustedDevice = typeof userTrustedDevices.$inferSelect;
export type NewUserTrustedDevice = typeof userTrustedDevices.$inferInsert;
