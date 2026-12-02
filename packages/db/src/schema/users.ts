/**
 * packages/db/src/schema/users.ts
 *
 * Staff + client users. Drafted at P0-25; lands in 0000_baseline.
 * Reshaped at P0-11(a) for @auth/drizzle-adapter compatibility.
 *
 * Tenant model (per data-model-reference §0000_baseline):
 *   `users` is `[US]` user-scoped — no tenant_id; access keyed by row owner.
 *   The TenantScoped-user annotation drives eslint-plugin-bobos to require
 *   user-keyed filtering on direct queries.
 *
 * Auth.js v5 backing table — the adapter calls `createUser({ name, email,
 * emailVerified, image })`. To accept that shape:
 *   - `name` is nullable (Auth.js may not always have a profile name).
 *   - `email_verified` (NOT `email_verified_at`) is the column name the
 *     adapter expects in MySQL.
 *   - `image` is the avatar URL the adapter persists from the OAuth profile.
 *   - `role` defaults to 'client_user' so OAuth-created rows satisfy NOT NULL
 *     without the adapter knowing about our app-specific role enum. Admin
 *     promotion changes the role post-signup.
 *   - `id` stays bigint autoincrement: the adapter's MySQL flavor recognizes
 *     autoincrement as a default and skips passing an id, then re-reads the
 *     row by email after insert.
 *
 * The `email` UNIQUE constraint is the auth lookup path.
 */

import {
  mysqlTable,
  bigint,
  boolean,
  varchar,
  mysqlEnum,
  datetime,
  index,
} from 'drizzle-orm/mysql-core';

import { userTypes } from './user_types';

// The access model these roles drive lives in apps/web/lib/access-model.ts:
// founder/admin/builder see every workflow and the data streams;
// operator (staff) and client_user are members scoped to the workflows
// tagged with their department (user_type_id).
//
// MySQL stores enum values by ordinal: append new roles at the END so the
// ALTER stays metadata-only and never remaps existing rows.
export const userRole = ['founder', 'client_user', 'operator', 'admin', 'builder'] as const;
export type UserRole = (typeof userRole)[number];

/**
 * @TenantScoped user
 */
export const users = mysqlTable(
  'users',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    email: varchar('email', { length: 255 }).notNull().unique(),
    // Nullable — Auth.js v5 adapter may insert a user without a profile name
    // (e.g. OIDC providers that don't expose `name`). Backfilled from the
    // OAuth profile when present.
    name: varchar('name', { length: 200 }),
    role: mysqlEnum('role', userRole).notNull().default('client_user'),

    // Business user type (Admin / Accounting / Operations / ... — the
    // admin-manageable user_types registry). Drives which orchestrator
    // /chat routes to. NULL = untyped → portal-default orchestrator.
    // ON DELETE SET NULL: removing a type never strands its users.
    userTypeId: bigint('user_type_id', { mode: 'number', unsigned: true }).references(
      () => userTypes.id,
      { onDelete: 'set null', onUpdate: 'cascade' }
    ),

    // Google SSO subject claim. Nullable for users created via other paths
    // (admin invite, future SAML). UNIQUE because it's a hard identity.
    googleSsoId: varchar('google_sso_id', { length: 255 }).unique(),

    // Adapter-supplied avatar URL. Nullable.
    image: varchar('image', { length: 512 }),

    // Auth.js adapter writes here when a verification flow completes.
    // For Google OAuth, this is set to the OAuth callback timestamp; for
    // future email magic-link flows, it's set when the token is consumed.
    emailVerified: datetime('email_verified', { mode: 'date', fsp: 3 }),

    // Soft delete. Hard delete is a two-person admin op (§23.6) — we don't
    // expose a destructive path through the application.
    deletedAt: datetime('deleted_at', { mode: 'date', fsp: 3 }),

    // Admin-initiated force-reauthentication marker (P15-65f / S93 — the
    // OAuth-substrate analog to a conventional password-reset; carry-52
    // closes here). NULL = never force-reauth'd. Non-NULL = the timestamp
    // of the most recent admin force-reauth event. Auth helpers compare
    // this against the JWT `iat` (issued-at) claim — when bumped_at > iat
    // the user is redirected to /auth/signin?reauth=required on their next
    // protected page load. Re-auth via Google mints a fresh JWT with a
    // current iat > bumped_at and the user is recognized again.
    sessionVersionBumpedAt: datetime('session_version_bumped_at', { mode: 'date', fsp: 3 }),

    // User-facing TOTP 2FA enrollment marker (P15-65f / S98 — carry-88).
    // NULL = not enrolled in 2FA. Non-NULL = most-recent enrollment
    // timestamp. Auth.js v5 events.signIn reads this on initial OAuth
    // callback to stamp token.requires2faVerification; the middleware
    // redirects to /auth/2fa when the flag is set + the path is not
    // already /auth/2fa. Disable-2FA flow flips this back to NULL.
    twoFactorEnabledAt: datetime('two_factor_enabled_at', { mode: 'date', fsp: 3 }),

    // Most-recent successful 2FA verify timestamp (informational only;
    // NOT a guard column). Useful for admin observability (how long
    // since the user's last 2FA gate was passed) — analogous to last
    // sign-in tracking.
    lastTwoFactorUsedAt: datetime('last_two_factor_used_at', { mode: 'date', fsp: 3 }),

    // S148 Path BY — Daily team guidance briefing opt-out flag. Default
    // TRUE = enrolled (team gets the briefing by default per S148 Q4
    // sign-off; admin toggle for the rare "don't email me" case is a
    // S149+ Server Action). The Daily Team Guidance cron filters
    // WHERE daily_guidance_enabled = true so flipping this to false
    // immediately removes the user from the next tick's cohort.
    //
    // Applies ONLY to internal team roles; client_user rows are excluded by
    // the cron's role predicate regardless.
    dailyGuidanceEnabled: boolean('daily_guidance_enabled').notNull().default(true),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
    updatedAt: datetime('updated_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
  },
  (t) => ({
    roleIdx: index('users_role_idx').on(t.role),
  })
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
