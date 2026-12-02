/**
 * packages/db/src/schema/builder_mcp_keys.ts
 *
 * Personal keys for the builder MCP endpoint (/api/mcp/builder) — the path
 * the 2-5 named builders use to work on the server from Claude Code / Claude
 * Desktop once it sits behind your VPN.
 *
 * One row per issued key, owned by ONE user: every MCP call made with it is
 * attributed to that person in audit_log. The plaintext token is shown once
 * at issue and never stored — token_hash is its SHA-256 hex.
 *
 * Active-row predicate: revoked_at IS NULL AND expires_at > NOW(). The
 * owner must ALSO still be an active founder/builder at call time — demoting
 * or soft-deleting the user disables the key without touching this row.
 *
 * FK contract: user_id → users(id) ON DELETE CASCADE.
 */

import { mysqlTable, bigint, varchar, datetime, index, uniqueIndex } from 'drizzle-orm/mysql-core';

import { users } from './users';

/**
 * @TenantScoped user
 */
export const builderMcpKeys = mysqlTable(
  'builder_mcp_keys',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    userId: bigint('user_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),

    label: varchar('label', { length: 100 }).notNull(),

    tokenHash: varchar('token_hash', { length: 64 }).notNull(),

    // The founder who issued it (audit trail; NULL if that user is gone).
    createdByUserId: bigint('created_by_user_id', { mode: 'number', unsigned: true }),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
    lastUsedAt: datetime('last_used_at', { mode: 'date', fsp: 3 }),
    expiresAt: datetime('expires_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
    revokedAt: datetime('revoked_at', { mode: 'date', fsp: 3 }),
  },
  (t) => ({
    tokenHashUniq: uniqueIndex('builder_mcp_keys_token_hash_uniq').on(t.tokenHash),
    userActiveIdx: index('builder_mcp_keys_user_active_idx').on(t.userId, t.revokedAt),
  })
);

export type BuilderMcpKey = typeof builderMcpKeys.$inferSelect;
export type NewBuilderMcpKey = typeof builderMcpKeys.$inferInsert;
