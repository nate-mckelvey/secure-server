/**
 * packages/db/src/schema/user_credentials.ts
 *
 * S255 Path PE-2 — email+password credential store backing the DORMANT
 * Auth.js Credentials provider (`CREDENTIALS_LOGIN_ENABLED` unset = the
 * provider is not registered; Google OAuth unchanged). Lands in
 * migration 0075.
 *
 * CREDENTIAL-LOCATION DOCTRINE (scope v2 D2v2): credentials live ONLY
 * here — NEVER on legacy_clients_archive. The S158 LEGACY-ARCHIVE-
 * CREDENTIAL-MATERIAL-EXCLUSION rule is deliberately AMENDED at PE-2,
 * not violated: legacy password hashes enter v2 exactly once, at PE-4
 * bulk-migration time, into THIS user-scoped auth table; the archive
 * itself stays credential-free and replaceable.
 *
 * Hash format: bcrypt only — `$2y$`/`$2a$`/`$2b$` 60-char
 * (@client/shared/credentials-password.ts; bcryptjs verifies `$2y$`
 * natively). Anything else is refused, never a fallthrough compare. The
 * legacy_md5 scheme and its `upgraded_at` stamp were removed in migration
 * 0015.
 *
 * Lockout model (time-based; NO admin-unlock dependency):
 *   `failed_attempt_count` counts consecutive failures; when it crosses
 *   CREDENTIALS_LOGIN_MAX_FAILED_ATTEMPTS the row gets `locked_until` =
 *   now + lockout window. Attempts while locked fail with the SAME
 *   enumeration-safe message as a wrong password. The first failure
 *   after the window expires resets the counter to 1; success resets it
 *   to 0 and clears `locked_until`.
 *
 * Tenant model (per the account_security_tokens precedent):
 *   TenantScoped user — NO tenant_id; rows key on user_id directly.
 *   The sign-in path has no session context (pre-auth), so reads/writes
 *   run through `adminScopedQuery()` — the user_id is resolved FROM the
 *   submitted email at authorize time.
 *
 * Single-writer contract:
 *   - SELECT:  ONLY packages/db/src/user-credentials.ts loaders, consumed
 *              by the authorize() core (apps/web/lib/credentials-auth/).
 *   - INSERT:  PE-4 bulk import + PE-3 reset flow (neither exists yet —
 *              at PE-2 the table is written only by upgrade/counter
 *              UPDATEs against rows that do not exist yet in prod; the
 *              surface ships fully inert).
 *   - UPDATE:  failed-attempt counter + lockout, via
 *              packages/db/src/user-credentials.ts.
 *
 * SECURITY (S88 class): the password plaintext and the stored hash are
 * NEVER logged, audited, or forwarded to Sentry. Audit payloads carry
 * userId + scheme + counters only.
 */

import {
  mysqlTable,
  bigint,
  int,
  varchar,
  mysqlEnum,
  datetime,
  uniqueIndex,
} from 'drizzle-orm/mysql-core';
import { sql } from 'drizzle-orm';

import { users } from './users';

// Parser-enforced hash-scheme universe. MUST stay in sync with the SQL
// ENUM on `user_credentials.hash_scheme` (migration 0011).
export const userCredentialHashSchemes = ['bcrypt'] as const;
export type UserCredentialHashScheme = (typeof userCredentialHashSchemes)[number];

/**
 * @TenantScoped user
 */
export const userCredentials = mysqlTable(
  'user_credentials',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    // FK → users(id), UNIQUE — at most one credential row per user.
    // ON DELETE CASCADE: hard-deleting a user removes the credential.
    userId: bigint('user_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),

    // bcrypt (60 chars). varchar(100) leaves headroom for future bcrypt
    // cost-parameter growth.
    passwordHash: varchar('password_hash', { length: 100 }).notNull(),

    hashScheme: mysqlEnum('hash_scheme', userCredentialHashSchemes).notNull(),

    // Set by the PE-4 bulk import; NULL for in-app-minted credentials.
    importedFromLegacyAt: datetime('imported_from_legacy_at', { mode: 'date', fsp: 3 }),

    // Consecutive-failure counter; see lockout model in the header.
    failedAttemptCount: int('failed_attempt_count', { unsigned: true }).notNull().default(0),

    // Time-based lockout horizon. NULL = not locked.
    lockedUntil: datetime('locked_until', { mode: 'date', fsp: 3 }),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 })
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP(3))`),
    updatedAt: datetime('updated_at', { mode: 'date', fsp: 3 })
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP(3))`),
  },
  (t) => ({
    userIdUniq: uniqueIndex('user_credentials_user_id_uq').on(t.userId),
  })
);

export type UserCredential = typeof userCredentials.$inferSelect;
export type NewUserCredential = typeof userCredentials.$inferInsert;
