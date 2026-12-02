/**
 * packages/db/src/schema/accounts.ts
 *
 * Auth.js v5 OAuth account linkage. Lands in 0001_auth_adapter at P0-11(a).
 *
 * Tenant model: `[US]` — user-scoped. One row per (provider, providerAccountId)
 * tuple, FKed to `users.id`. The eslint-plugin-bobos rule fires on direct
 * queries; in practice, only the @auth/drizzle-adapter package reads/writes
 * this table (we never query it from app code), and the adapter's queries
 * filter by (provider, providerAccountId) — also a row-owner-style lookup
 * for OAuth flows.
 *
 * Adapter contract (per `@auth/drizzle-adapter/lib/mysql.ts`):
 *   userId, type, provider, providerAccountId, refresh_token, access_token,
 *   expires_at, token_type, scope, id_token, session_state — composite PK
 *   on (provider, providerAccountId).
 *
 * Phase 0: written by Google OAuth on first sign-in. Phase 1+: additional
 * providers (Microsoft, SAML) link rows here.
 */

import { mysqlTable, bigint, varchar, text, int, primaryKey, index } from 'drizzle-orm/mysql-core';

import { users } from './users';

/**
 * @TenantScoped user
 */
export const accounts = mysqlTable(
  'accounts',
  {
    userId: bigint('user_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),

    // 'oauth' | 'oidc' | 'email' | 'webauthn' — Auth.js v5 account types.
    // Stored as varchar (not enum) because the set is library-defined and
    // grows without notice.
    type: varchar('type', { length: 50 }).notNull(),

    provider: varchar('provider', { length: 100 }).notNull(),
    providerAccountId: varchar('provider_account_id', { length: 255 }).notNull(),

    // OAuth tokens — nullable. Lengths are conservative; some IdPs return
    // very large id_tokens.
    refreshToken: text('refresh_token'),
    accessToken: text('access_token'),
    expiresAt: int('expires_at'),
    tokenType: varchar('token_type', { length: 50 }),
    scope: varchar('scope', { length: 512 }),
    idToken: text('id_token'),
    sessionState: varchar('session_state', { length: 255 }),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.provider, t.providerAccountId] }),
    userIdx: index('accounts_user_idx').on(t.userId),
  })
);

export type Account = typeof accounts.$inferSelect;
export type NewAccount = typeof accounts.$inferInsert;
