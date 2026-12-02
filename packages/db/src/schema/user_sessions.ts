/**
 * packages/db/src/schema/user_sessions.ts
 *
 * Auth.js v5 DB-backed sessions. Drafted at P0-25; lands in 0000_baseline.
 * Reshaped at P0-11(a) for @auth/drizzle-adapter compatibility.
 *
 * Tenant model: `[US]` — user-scoped, no tenant_id. The session lookup itself
 * is by `session_token` (PK). The `user_id` FK enforces the link to the row
 * owner.
 *
 * Adapter contract: the @auth/drizzle-adapter MySQL flavor expects
 * `sessionToken` as the primary key column. The previous shape (separate
 * `id` PK + UNIQUE `session_token`) doesn't match — every session-lookup the
 * adapter performs goes through `sessionToken`, and inserts don't pass an
 * `id` value, so a separate `id` PK would either need a default or fail
 * NOT NULL on insert.
 *
 * Note on JWT-vs-database session strategy: this table is part of the
 * adapter contract but is only WRITTEN to when `session.strategy: 'database'`.
 * Phase 0 runs `'jwt'` strategy (so the Edge Runtime middleware in
 * `apps/web/middleware.ts` can validate sessions without pulling in
 * mysql2 — see the S10 hardening notes in `apps/web/auth.config.ts`).
 * The table is kept in schema for the future middleware refactor that will
 * graduate sessions to DB-backed storage.
 */

import { mysqlTable, bigint, varchar, datetime, index } from 'drizzle-orm/mysql-core';

import { users } from './users';

/**
 * @TenantScoped user
 */
export const userSessions = mysqlTable(
  'user_sessions',
  {
    sessionToken: varchar('session_token', { length: 255 }).primaryKey(),

    userId: bigint('user_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    expires: datetime('expires', { mode: 'date', fsp: 3 }).notNull(),
  },
  (t) => ({
    userIdx: index('user_sessions_user_idx').on(t.userId),
    expiresIdx: index('user_sessions_expires_idx').on(t.expires),
  })
);

export type UserSession = typeof userSessions.$inferSelect;
export type NewUserSession = typeof userSessions.$inferInsert;
