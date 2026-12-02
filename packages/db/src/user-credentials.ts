/**
 * packages/db/src/user-credentials.ts
 *
 * S255 Path PE-2 — persistence layer for the DORMANT Credentials-provider
 * sign-in path. ALL reads/writes on `user_credentials` go through this
 * module (single-writer contract; see schema/user_credentials.ts header).
 *
 * Division of labor: every DECISION is pure and lives in
 * @client/shared/credentials-password.ts (format dispatch, verify, lockout
 * transitions); this module only loads the account row and persists the
 * already-decided state. That keeps the security policy unit-tested
 * without SQL fixtures and this file boring.
 *
 * Tenant model: user-scoped table, but the sign-in path is PRE-AUTH (no
 * session context — the user_id is resolved FROM the submitted email), so
 * every call runs through `adminScopedQuery()` per the
 * account_security_tokens precedent.
 *
 * SECURITY (S88 class): the stored hash flows out of this module ONLY to
 * the verify core; error outcomes carry the thrown error for Sentry at
 * the caller but NEVER the hash or password.
 *
 * S256 PE-3 — the forgot/reset-password flow adds two surfaces here:
 *   - `findPasswordResetUserByEmail` (users-only lookup; a
 *     user_credentials row is NOT required — reset is how never-imported
 *     users mint their first credential);
 *   - `upsertUserCredentialBcrypt` (INSERT-or-UPDATE on the user_id
 *     UNIQUE key; always lands a bcrypt hash + clears the lockout state;
 *     `imported_from_legacy_at` is NEVER touched on the update path).
 *
 * NEVER throws on the public API — discriminated outcomes (house style).
 */

import { adminScopedQuery } from '@client/shared';
import { eq } from 'drizzle-orm';

import { db } from './index';
import { users, type UserRole } from './schema/users';
import { userCredentials, type UserCredentialHashScheme } from './schema/user_credentials';

// ---------------------------------------------------------------------------
// TYPES
// ---------------------------------------------------------------------------

/** Joined users ⨝ user_credentials row for one sign-in attempt. */
export interface CredentialsLoginAccount {
  userId: number;
  email: string;
  name: string | null;
  image: string | null;
  role: UserRole;
  userDeletedAt: Date | null;
  credentialId: number;
  passwordHash: string;
  hashScheme: UserCredentialHashScheme;
  failedAttemptCount: number;
  lockedUntil: Date | null;
}

export type FindCredentialsLoginAccountResult =
  | { ok: true; account: CredentialsLoginAccount | null }
  | { ok: false; kind: 'lookup_failed'; error: unknown };

export type PersistCredentialsLoginStateResult =
  | { ok: true }
  | { ok: false; kind: 'persist_failed'; error: unknown };

// ---------------------------------------------------------------------------
// READ
// ---------------------------------------------------------------------------

/**
 * Load the user + credential pair for a sign-in attempt by NORMALIZED
 * (lowercased) email. Returns `account: null` when the user does not
 * exist OR has no credential row — the caller fails uniformly either way
 * (enumeration safety lives at the caller's message layer).
 */
export async function findCredentialsLoginAccountByEmail(
  emailLowercased: string
): Promise<FindCredentialsLoginAccountResult> {
  try {
    const rows = await adminScopedQuery('credentials_login.account_lookup', async () =>
      db
        .select({
          userId: users.id,
          email: users.email,
          name: users.name,
          image: users.image,
          role: users.role,
          userDeletedAt: users.deletedAt,
          credentialId: userCredentials.id,
          passwordHash: userCredentials.passwordHash,
          hashScheme: userCredentials.hashScheme,
          failedAttemptCount: userCredentials.failedAttemptCount,
          lockedUntil: userCredentials.lockedUntil,
        })
        .from(users)
        .innerJoin(userCredentials, eq(userCredentials.userId, users.id))
        .where(eq(users.email, emailLowercased))
        .limit(1)
    );
    const row = (rows as CredentialsLoginAccount[])[0];
    return { ok: true, account: row ?? null };
  } catch (error) {
    return { ok: false, kind: 'lookup_failed', error };
  }
}

// ---------------------------------------------------------------------------
// READ — password-reset request lookup (S256 PE-3)
// ---------------------------------------------------------------------------

/** Minimal users-row shape for the reset-request flow. */
export interface PasswordResetUser {
  userId: number;
  email: string;
  name: string | null;
  deletedAt: Date | null;
}

export type FindPasswordResetUserResult =
  | { ok: true; user: PasswordResetUser | null }
  | { ok: false; kind: 'lookup_failed'; error: unknown };

/**
 * Load the users row for a forgot-password request by NORMALIZED
 * (lowercased) email. Deliberately does NOT join user_credentials —
 * a user with no credential row is a valid reset subject (the reset
 * UPSERT mints their first row). Pre-auth path → adminScopedQuery.
 */
export async function findPasswordResetUserByEmail(
  emailLowercased: string
): Promise<FindPasswordResetUserResult> {
  try {
    const rows = await adminScopedQuery('credentials_password_reset.user_lookup', async () =>
      db
        .select({
          userId: users.id,
          email: users.email,
          name: users.name,
          deletedAt: users.deletedAt,
        })
        .from(users)
        .where(eq(users.email, emailLowercased))
        .limit(1)
    );
    const row = (rows as PasswordResetUser[])[0];
    return { ok: true, user: row ?? null };
  } catch (error) {
    return { ok: false, kind: 'lookup_failed', error };
  }
}

// ---------------------------------------------------------------------------
// WRITE — failure counter / lockout / upgrade
// ---------------------------------------------------------------------------

/**
 * Persist the post-failure lockout state computed by the PURE
 * `applyFailedLoginAttempt` (@client/shared). The caller passes the
 * already-applied state — this function makes no decisions.
 */
export async function persistCredentialsLoginFailure(opts: {
  credentialId: number;
  failedAttemptCount: number;
  lockedUntil: Date | null;
  now: Date;
}): Promise<PersistCredentialsLoginStateResult> {
  try {
    await adminScopedQuery('credentials_login.record_failure', async () =>
      db
        .update(userCredentials)
        .set({
          failedAttemptCount: opts.failedAttemptCount,
          lockedUntil: opts.lockedUntil,
          updatedAt: opts.now,
        })
        .where(eq(userCredentials.id, opts.credentialId))
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
}

/** Reset the failure counter + lockout after a successful verify. */
export async function resetCredentialsLoginFailures(opts: {
  credentialId: number;
  now: Date;
}): Promise<PersistCredentialsLoginStateResult> {
  try {
    await adminScopedQuery('credentials_login.reset_failures', async () =>
      db
        .update(userCredentials)
        .set({ failedAttemptCount: 0, lockedUntil: null, updatedAt: opts.now })
        .where(eq(userCredentials.id, opts.credentialId))
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
}

// ---------------------------------------------------------------------------
// WRITE — password-reset upsert (S256 PE-3)
// ---------------------------------------------------------------------------

export type UpsertUserCredentialResult =
  | { ok: true; created: boolean }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * Set a user's password to a freshly minted bcrypt hash, creating the
 * user_credentials row if none exists (the user_id UNIQUE key drives the
 * INSERT ... ON DUPLICATE KEY UPDATE). A successful reset always:
 *   - lands hash_scheme='bcrypt' (regardless of what was stored before),
 *   - clears the lockout state (failed_attempt_count=0, locked_until=NULL)
 *     — a proven email-control reset ends a lockout,
 *   - leaves `imported_from_legacy_at` UNTOUCHED on the update path
 *     (provenance is historical fact, not current-hash state) and NULL on
 *     the insert path (an in-app-minted credential).
 *
 * `created` discriminates via the MySQL affectedRows convention for
 * ON DUPLICATE KEY UPDATE: 1 = inserted, 2 = updated (0 = no-op update).
 */
export async function upsertUserCredentialBcrypt(opts: {
  userId: number;
  passwordHash: string;
  now: Date;
}): Promise<UpsertUserCredentialResult> {
  try {
    const result = await adminScopedQuery(
      'credentials_password_reset.upsert_credential',
      async () =>
        db
          .insert(userCredentials)
          .values({
            userId: opts.userId,
            passwordHash: opts.passwordHash,
            hashScheme: 'bcrypt',
            importedFromLegacyAt: null,
            failedAttemptCount: 0,
            lockedUntil: null,
            createdAt: opts.now,
            updatedAt: opts.now,
          })
          .onDuplicateKeyUpdate({
            set: {
              passwordHash: opts.passwordHash,
              hashScheme: 'bcrypt',
              failedAttemptCount: 0,
              lockedUntil: null,
              updatedAt: opts.now,
            },
          })
    );
    const header = (result as unknown[])?.[0] as { affectedRows?: number } | undefined;
    const created = header?.affectedRows === 1;
    return { ok: true, created };
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
}
