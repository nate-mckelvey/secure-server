/**
 * packages/db/src/schema/user_2fa_recovery_codes.ts
 *
 * P15-65f-user-facing-2fa / S98 — Recovery codes for the user-facing 2FA
 * surface. Closes carry-88 (in tandem with user_2fa_secrets).
 *
 * Token-lifecycle pattern at N=4-validated by S98:
 *   - S77 mcp_api_keys                 (N=1)
 *   - S95 email_unsubscribe_tokens     (N=2)
 *   - S97 account_security_tokens      (N=3) — triggered crypto consolidation
 *   - S98 user_2fa_recovery_codes      (N=4) — THIS table
 *
 *   N=4 validates the rule-of-three consolidation at @client/shared/crypto.
 *   `hashRecoveryCode` (in @client/shared/two-factor) thin-delegates over
 *   `hashToken` — locked in by the parity test in two-factor.test.ts.
 *
 * Hash-at-rest contract (clones S77 + S95 + S97 verbatim):
 *   Plaintext recovery codes generated via @client/shared/two-factor
 *   `generateRecoveryCodes()` flow through the enrollment Server Action,
 *   shown ONCE to the user in the plaintext-show-once modal, then dropped.
 *   `code_hash` VARCHAR(64) stores SHA-256 hex of the NORMALIZED form
 *   (no hyphens, uppercase) via `hashRecoveryCode`. UNIQUE on
 *   `code_hash` makes lookup O(1) and rejects duplicate hashes
 *   (vanishingly improbable with 60-bit entropy per code but defense-in-
 *   depth).
 *
 * Tenant model:
 *   TenantScoped user. NO tenant_id column.
 *
 * One-batch invariant:
 *   On enrollment the Server Action INSERTs 10 rows in a batch with the
 *   same `generation_batch_id` (UUID). On regenerate-codes (carry-88
 *   sub-flow), the action DELETEs all unused codes for the user (used
 *   ones stay for audit) and INSERTs a NEW 10-row batch with a fresh
 *   batch id. The `(user_id, generation_batch_id, used_at)` composite
 *   index lets the UI / admin loader query "how many unused codes left
 *   in the active batch" with a single indexed lookup.
 *
 * Single-use semantics:
 *   On redeem (the recovery-code path at /auth/2fa), an atomic
 *   UPDATE-then-SELECT (S95 codification) flips used_at = NOW() WHERE
 *   code_hash = ? AND used_at IS NULL. Concurrent redeems of the same
 *   code pick a winner atomically — only one wins the UPDATE; the rest
 *   route through 'already_used'.
 *
 * FK contract:
 *   `user_id` → users(id) ON DELETE CASCADE ON UPDATE CASCADE.
 *
 * Plaintext leak surface (S95 codification):
 *   Plaintext codes NEVER in audit_log / Sentry / logger. The
 *   `recovery_code_used` audit row records `codeId` + `remainingUnusedCount`
 *   + truncatedIp; the plaintext stays in memory only for the duration
 *   of the verify call.
 */

import { mysqlTable, bigint, varchar, datetime, index, uniqueIndex } from 'drizzle-orm/mysql-core';

import { users } from './users';

/**
 * @TenantScoped user
 */
export const user2faRecoveryCodes = mysqlTable(
  'user_2fa_recovery_codes',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    // FK to users(id) — ON DELETE CASCADE.
    userId: bigint('user_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),

    // SHA-256 hex digest of the normalized plaintext (12 base32 chars,
    // no hyphens). 64 chars. UNIQUE for O(1) lookup.
    codeHash: varchar('code_hash', { length: 64 }).notNull(),

    // Groups the 10 codes from a single enrollment / regenerate event
    // together. UUID v4 (36 chars).
    generationBatchId: varchar('generation_batch_id', { length: 36 }).notNull(),

    issuedAt: datetime('issued_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),

    // NULL = unused (eligible for redeem). Non-NULL = redeem timestamp.
    usedAt: datetime('used_at', { mode: 'date', fsp: 3 }),

    // REDEEM-time client IP (/16 IPv4 or /48 IPv6 via @client/shared/
    // truncate-client-ip).
    usedIp: varchar('used_ip', { length: 45 }),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
  },
  (t) => ({
    codeHashUniq: uniqueIndex('user_2fa_recovery_codes_code_hash_uniq').on(t.codeHash),
    userBatchUsedIdx: index('user_2fa_recovery_codes_user_batch_used_idx').on(
      t.userId,
      t.generationBatchId,
      t.usedAt
    ),
    userIdx: index('user_2fa_recovery_codes_user_idx').on(t.userId),
  })
);

export type User2faRecoveryCode = typeof user2faRecoveryCodes.$inferSelect;
export type NewUser2faRecoveryCode = typeof user2faRecoveryCodes.$inferInsert;
