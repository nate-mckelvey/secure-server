/**
 * packages/db/src/schema/user_2fa_secrets.ts
 *
 * P15-65f-user-facing-2fa / S98 — Encrypted-at-rest TOTP shared secret
 * for the user-facing 2FA surface. Closes carry-88 (in tandem with
 * user_2fa_recovery_codes).
 *
 * FIRST symmetric-encryption-at-rest pattern in the codebase. Distinct
 * from the S77 + S95 + S97 + S98-recovery-codes one-way hashing pattern:
 * TOTP verification requires the original secret to recompute the
 * current 6-digit code on every sign-in. The `encrypted_secret` column
 * stores `base64(iv || authTag || ciphertext)` per @client/shared/
 * encryption — self-contained AES-256-GCM blob.
 *
 * `encryption_key_id` annotates which key version produced the blob.
 * At S98 the only value is 'default'; future key-rotation (carry-90)
 * re-encrypts existing rows with non-default ids without a schema
 * change.
 *
 * Tenant model (per data-model-reference §0001_auth_adapter):
 *   TenantScoped user — secrets belong to the enrolled user account.
 *   NO tenant_id column. The require-tenant-scope eslint rule's `user`
 *   handler accepts `<var>.userId` for query forms; every SELECT/UPDATE
 *   on this table runs through `adminScopedQuery()`.
 *
 * One-active-secret invariant:
 *   At any moment a user has AT MOST one ACTIVE row (disabled_at IS NULL).
 *   Enforced at the SQL layer via a composite UNIQUE on (user_id,
 *   disabled_at) — when a row is disabled (disable-2FA flow), the
 *   `disabled_at` timestamp makes the row distinct from a future
 *   re-enrollment row. Historical rows are retained for audit purposes
 *   (the disable_at column carries the off timestamp).
 *
 * FK contract:
 *   `user_id` → users(id) ON DELETE CASCADE ON UPDATE CASCADE. Hard-
 *   deleting a user (rare; legal-hold expiry) cascades-delete their
 *   2FA secret — no orphan rows possible.
 *
 * Single-writer / single-redeemer contract:
 *   - INSERT path: enrollment Server Action (verifyTwoFactorEnrollmentAction)
 *     at apps/web/app/account/security/2fa/enroll/actions.ts.
 *   - UPDATE (disable) path: confirmDisableTwoFactorAction at
 *     apps/web/app/account/security/2fa/disable/confirm/actions.ts.
 *   - SELECT path: verifyTwoFactorAtSignInAction at
 *     apps/web/app/auth/2fa/actions.ts.
 *
 * Plaintext leak surface (S95 codification, extended at S98):
 *   The decrypted TOTP secret NEVER persists in audit_log / Sentry /
 *   logger / Resend tags. Only the encrypted_secret blob touches the DB.
 *   At decrypt time the plaintext bytes live in memory only for the
 *   duration of the verify call.
 */

import { mysqlTable, bigint, varchar, datetime, index, uniqueIndex } from 'drizzle-orm/mysql-core';

import { users } from './users';

/**
 * @TenantScoped user
 */
export const user2faSecrets = mysqlTable(
  'user_2fa_secrets',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    // FK to users(id) — ON DELETE CASCADE.
    userId: bigint('user_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),

    // base64(iv || authTag || ciphertext) — see @client/shared/encryption.
    // 512 chars accommodates 20-byte secret + 12-byte IV + 16-byte tag,
    // base64-encoded, with healthy slack for future longer secrets.
    encryptedSecret: varchar('encrypted_secret', { length: 512 }).notNull(),

    // Annotation column — at S98 always 'default'. Future rotation uses
    // distinct ids.
    encryptionKeyId: varchar('encryption_key_id', { length: 64 }).notNull().default('default'),

    enrolledAt: datetime('enrolled_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),

    // NULL = active. Non-NULL = disabled at this moment. Historical rows
    // are retained for the audit trail.
    disabledAt: datetime('disabled_at', { mode: 'date', fsp: 3 }),

    // Most-recent successful verify timestamp (informational only; NOT a
    // guard column).
    lastUsedAt: datetime('last_used_at', { mode: 'date', fsp: 3 }),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
    updatedAt: datetime('updated_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
  },
  (t) => ({
    // Enforces at most one active row per user (disabled_at NULL is the
    // distinct value for the active row; disabled rows differ by their
    // disabled_at timestamp).
    activeUserUniq: uniqueIndex('user_2fa_secrets_active_user_uniq').on(t.userId, t.disabledAt),
    userIdx: index('user_2fa_secrets_user_idx').on(t.userId),
  })
);

export type User2faSecret = typeof user2faSecrets.$inferSelect;
export type NewUser2faSecret = typeof user2faSecrets.$inferInsert;
