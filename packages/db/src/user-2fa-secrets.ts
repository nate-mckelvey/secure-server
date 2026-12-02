/**
 * packages/db/src/user-2fa-secrets.ts
 *
 * P15-65f-user-facing-2fa / S98 — Schema-adjacent helper for the
 * `user_2fa_secrets` table. 11TH schema-adjacent helper.
 *
 * S104 — Migrated `insertUser2faSecret` onto the S102/S103 helper-builder
 * factory. The other 3 surfaces stay INLINE per S104 codification (see
 * INLINE-RATIONALE blocks below).
 *
 * Schema-adjacent helper count after S98: 11 (carry-OUT-S102 migration
 * trigger; factory IMPLEMENTED at S103).
 *
 * Single-writer / single-disabler contract:
 *   - INSERT path: ONLY `verifyTwoFactorEnrollmentAction`
 *     (apps/web/app/account/security/2fa/enroll/actions.ts).
 *   - UPDATE (disable) path: ONLY `confirmDisableTwoFactorAction`
 *     (apps/web/app/account/security/2fa/disable/confirm/actions.ts).
 *   - SELECT path: `verifyTwoFactorAtSignInAction` (apps/web/app/auth/2fa/
 *     actions.ts) AND the loader for /account/security to render
 *     enabled/disabled status.
 *
 * Encryption-at-rest:
 *   The encryptedSecret is opaque to this helper — encrypt() happens in
 *   the Server Action via @client/shared/encryption.encrypt, then the
 *   blob string is passed in. Decrypt happens at verify-time via
 *   @client/shared/encryption.decrypt. This helper just persists the
 *   blob verbatim.
 */

import { adminScopedQuery } from '@client/shared';
import { and, eq, isNull } from 'drizzle-orm';

import { db, user2faSecrets } from './index';
import type { User2faSecret } from './schema';
import { buildCrudHelpers } from './helper-builder';

// ---------------------------------------------------------------------------
// Factory-built CRUD surface (S102 helper-builder; S104 N=2 consumer).
// Only `insertOne` is used at this surface; other 6 factory surfaces are not
// wired because user-2fa-secrets' UPDATE/SELECT paths are bespoke (see
// INLINE-RATIONALE below).
// ---------------------------------------------------------------------------

const crud = buildCrudHelpers<typeof user2faSecrets, User2faSecret>({
  reasonPrefix: 'user_2fa_secret',
  table: user2faSecrets,
  primaryKeyColumn: user2faSecrets.id,
  softDeleteColumn: user2faSecrets.disabledAt,
  softDeleteJsKey: 'disabledAt',
  tenantColumn: user2faSecrets.userId,
});

// ---------------------------------------------------------------------------
// INSERT — called by verifyTwoFactorEnrollmentAction on a successful first
// code verification at enrollment time. Factory's insertOne.
// ---------------------------------------------------------------------------

export interface InsertUser2faSecretOptions {
  /** Owning user id. */
  userId: number;
  /** base64(iv || authTag || ciphertext) from @client/shared/encryption.encrypt. */
  encryptedSecret: string;
  /** Key id stamped on the row. Defaults to 'default' (S98). */
  encryptionKeyId?: string;
  /** Moment of enrollment. */
  enrolledAt: Date;
}

export type InsertUser2faSecretResult =
  | { ok: true; id: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * INSERT a fresh active row for the user. The caller MUST have already
 * disabled (or never created) any existing active row — the partial
 * UNIQUE (user_id, disabled_at IS NULL) enforces at-most-one-active
 * invariant and will reject a duplicate.
 */
export async function insertUser2faSecret(
  opts: InsertUser2faSecretOptions
): Promise<InsertUser2faSecretResult> {
  return crud.insertOne({
    userId: opts.userId,
    encryptedSecret: opts.encryptedSecret,
    encryptionKeyId: opts.encryptionKeyId ?? 'default',
    enrolledAt: opts.enrolledAt,
    createdAt: opts.enrolledAt,
    updatedAt: opts.enrolledAt,
  });
}

// ---------------------------------------------------------------------------
// LOAD ACTIVE — INLINE-RATIONALE: single-active-invariant table.
//   The factory's `listByOwnerActive` returns ALL rows where (tenant=X AND
//   disabled_at IS NULL); this surface needs LIMIT 1 + a discriminated
//   ('active' / 'not_enrolled') outcome because the partial-UNIQUE constraint
//   `(user_id, disabled_at IS NULL)` guarantees at-most-one active row per
//   user. Modeling this through the factory's listByOwnerActive would force
//   callers to take rows[0] themselves and lose the discriminated outcome
//   (which the auth flow relies on for the 'not_enrolled' branch).
// Called by verifyTwoFactorAtSignInAction + the /account/security loader.
// ---------------------------------------------------------------------------

export type LoadActiveUser2faSecretOutcome =
  | { status: 'active'; secret: User2faSecret }
  | { status: 'not_enrolled' };

/**
 * Load the user's currently-active 2FA secret (disabled_at IS NULL).
 * Returns 'not_enrolled' when there is no active row — distinct from a
 * DB error, which propagates as a thrown exception via adminScopedQuery.
 */
export async function loadActiveUser2faSecretByUserId(
  userId: number
): Promise<LoadActiveUser2faSecretOutcome> {
  const rows = await adminScopedQuery('load_active_user_2fa_secret.select', async () =>
    db
      .select()
      .from(user2faSecrets)
      .where(and(eq(user2faSecrets.userId, userId), isNull(user2faSecrets.disabledAt)))
      .limit(1)
  );

  const row = rows[0];
  if (!row) return { status: 'not_enrolled' };
  return { status: 'active', secret: row };
}

// ---------------------------------------------------------------------------
// DISABLE — INLINE-RATIONALE: user-keyed (NOT pk-keyed) + multi-column set.
//   The factory's `softDeleteByPK` is keyed by (primary_key AND tenant AND
//   disabled_at IS NULL). This surface keys by (tenant AND disabled_at IS
//   NULL) WITHOUT a pk because the caller (confirmDisableTwoFactorAction)
//   only knows the user id, not the row id — the partial-UNIQUE invariant
//   guarantees at most one active row to disable. Additionally, this surface
//   ALSO sets `updatedAt` alongside `disabledAt`, which the factory's
//   single-column .set() pattern doesn't model. Stays inline.
// Called by confirmDisableTwoFactorAction.
// ---------------------------------------------------------------------------

export interface DisableUser2faSecretOptions {
  userId: number;
  disabledAt: Date;
}

export type DisableUser2faSecretOutcome =
  | { ok: true; disabledRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * Atomically mark the user's active 2FA secret as disabled (sets
 * disabled_at on the row). Returns the count of rows affected (0 if no
 * active row existed; 1 on the normal path). NEVER deletes — the row
 * stays in place for audit purposes.
 */
export async function disableActiveUser2faSecretByUserId(
  opts: DisableUser2faSecretOptions
): Promise<DisableUser2faSecretOutcome> {
  let updateResult: unknown;
  try {
    updateResult = await adminScopedQuery('disable_user_2fa_secret.update', async () =>
      db
        .update(user2faSecrets)
        .set({ disabledAt: opts.disabledAt, updatedAt: opts.disabledAt })
        .where(and(eq(user2faSecrets.userId, opts.userId), isNull(user2faSecrets.disabledAt)))
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }

  return { ok: true, disabledRows: extractAffectedRows(updateResult) };
}

// ---------------------------------------------------------------------------
// TOUCH LAST USED — INLINE-RATIONALE: user-keyed (NOT pk-keyed) + multi-
//   column set.
//   The factory's `touchLastUsedAt` is keyed by primary_key and sets a
//   single column. This surface keys by (user_id AND disabled_at IS NULL)
//   because the caller (verifyTwoFactorAtSignInAction) only has the user
//   id, AND it sets BOTH `lastUsedAt` and `updatedAt`. Stays inline.
// Called after each successful verify at sign-in.
// ---------------------------------------------------------------------------

/**
 * Update last_used_at on the active secret. Best-effort — failures here
 * are non-fatal (the user has already passed the gate; we just lose the
 * informational timestamp). The Server Action wraps this call in a
 * try/catch that captures to Sentry but does not fail the verify.
 */
export async function touchUser2faSecretLastUsedAt(opts: {
  userId: number;
  usedAt: Date;
}): Promise<void> {
  await adminScopedQuery('touch_user_2fa_secret.last_used_at', async () =>
    db
      .update(user2faSecrets)
      .set({ lastUsedAt: opts.usedAt, updatedAt: opts.usedAt })
      .where(and(eq(user2faSecrets.userId, opts.userId), isNull(user2faSecrets.disabledAt)))
  );
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function extractAffectedRows(updateResult: unknown): number {
  if (!Array.isArray(updateResult) || updateResult.length === 0) return 0;
  const head = updateResult[0];
  if (!head || typeof head !== 'object' || !('affectedRows' in head)) return 0;
  const n = (head as { affectedRows?: number }).affectedRows;
  return typeof n === 'number' && n >= 0 ? n : 0;
}
