/**
 * packages/db/src/schema/verification_tokens.ts
 *
 * Auth.js v5 single-use verification tokens. Lands in 0001_auth_adapter
 * at P0-11(a).
 *
 * Tenant model: `[PUB]` — platform. Tokens are pre-auth artifacts (the
 * lookup happens BEFORE a user is identified) keyed by (identifier, token).
 * No row owner; queries filter by identifier+token, not user_id.
 *
 * Adapter contract (per `@auth/drizzle-adapter/lib/mysql.ts`):
 *   identifier varchar, token varchar, expires datetime — composite PK
 *   (identifier, token).
 *
 * Phase 0: unused by Google OAuth (no email-based flows yet). Schema lands
 * now so the adapter can be wired with all four required tables; Phase 1+
 * will write rows here when email magic-link sign-in is added.
 */

import { mysqlTable, varchar, datetime, primaryKey } from 'drizzle-orm/mysql-core';

/**
 * @TenantScoped platform
 */
export const verificationTokens = mysqlTable(
  'verification_tokens',
  {
    // The thing being verified — typically an email address for magic-link
    // flows. Adapter passes this verbatim from the sign-in request.
    identifier: varchar('identifier', { length: 255 }).notNull(),

    // Single-use token. The adapter generates and consumes it; never
    // exposed to application code.
    token: varchar('token', { length: 255 }).notNull(),

    expires: datetime('expires', { mode: 'date', fsp: 3 }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.identifier, t.token] }),
  })
);

export type VerificationToken = typeof verificationTokens.$inferSelect;
export type NewVerificationToken = typeof verificationTokens.$inferInsert;
