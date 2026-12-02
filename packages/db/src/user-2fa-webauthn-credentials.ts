/**
 * packages/db/src/user-2fa-webauthn-credentials.ts
 *
 * Path-AE-webauthn-hardware-key-2fa / S102 — Schema-adjacent helper for the
 * `user_2fa_webauthn_credentials` table. 18TH schema-adjacent helper.
 * Closes carry-91 PERMANENTLY (in tandem with @client/shared/webauthn +
 * Server Actions + sign-in flow extension).
 *
 * S104 — Migrated 4 surfaces onto the S102/S103 helper-builder factory:
 *   - insertOne (insertWebauthnCredential)
 *   - countByOwnerActive (countActiveWebauthnCredentialsByUserId)
 *   - softDeleteByPK (softDeleteWebauthnCredentialById)
 *   - hardDeleteAllByOwner (deleteAllWebauthnCredentialsByUserId)
 * The other 3 surfaces stay INLINE (see INLINE-RATIONALE blocks).
 *
 * Counter ratchet (load-bearing security per S102 codification):
 *   bumpWebauthnCredentialCounter is an atomic UPDATE WHERE counter < newCounter
 *   AND id = ? AND disabled_at IS NULL. The verify path computes affectedRows
 *   to discriminate:
 *     - 1 row affected  → ok; the counter advanced.
 *     - 0 rows affected → reject; either rollback (cloned authenticator) OR
 *                          credential disabled mid-flow (use SELECT to
 *                          discriminate).
 *   The action layer Sentry-FATAL-captures + audit_logs the rollback
 *   discriminator + rejects the sign-in.
 *
 * Single-writer / single-disabler contract:
 *   - INSERT:        verifyWebauthnRegistrationAction
 *   - UPDATE counter: verifyWebauthnAtSignInAction (via bumpWebauthnCredentialCounter)
 *   - UPDATE disabled_at: confirmDisableWebauthnCredentialAction (token-bearing
 *                          GET-confirm + POST-redeem per S95)
 *   - DELETE (hard): GDPR cascade effect #7 + adminForceDisable2faAction
 *   - SELECT path: sign-in flow + /account/security loader + admin loader
 */

import { adminScopedQuery } from '@client/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { db, user2faWebauthnCredentials } from './index';
import type { User2faWebauthnCredential } from './schema';
import { buildCrudHelpers } from './helper-builder';

// ---------------------------------------------------------------------------
// Factory-built CRUD surface (S102 helper-builder; S104 N=4 consumer).
// 4 surfaces wired: insertOne / countByOwnerActive / softDeleteByPK /
// hardDeleteAllByOwner. List / find-by-credentialId / bumpCounter stay
// INLINE (see INLINE-RATIONALE blocks).
// ---------------------------------------------------------------------------

const crud = buildCrudHelpers<typeof user2faWebauthnCredentials, User2faWebauthnCredential>({
  reasonPrefix: 'user_2fa_webauthn_credential',
  table: user2faWebauthnCredentials,
  primaryKeyColumn: user2faWebauthnCredentials.id,
  softDeleteColumn: user2faWebauthnCredentials.disabledAt,
  softDeleteJsKey: 'disabledAt',
  tenantColumn: user2faWebauthnCredentials.userId,
});

// ---------------------------------------------------------------------------
// INSERT — called at enrollment after successful verifyRegistrationResponse.
// Factory's insertOne. NOTE: Buffer.from(opts.publicKey) preserves the raw
// CBOR byte representation (PUBLIC-KEY-STORAGE-FORMAT FOOTGUN — never
// base64-encode at this layer).
// ---------------------------------------------------------------------------

export interface InsertWebauthnCredentialOptions {
  userId: number;
  /** base64url credential id from the lib's registrationInfo.credential.id. */
  credentialId: string;
  /** Raw CBOR public key bytes from registrationInfo.credential.publicKey. */
  publicKey: Uint8Array;
  /** Counter at registration (typically 0). */
  counter: number;
  /** Transports reported by the authenticator (may be undefined). */
  transports?: string[];
  /** User-supplied device label. */
  deviceName: string;
  /** Authenticator AAGUID (may be empty for some authenticators). */
  aaguid: string | null;
  /** Moment of enrollment. */
  issuedAt: Date;
}

export type InsertWebauthnCredentialResult =
  | { ok: true; id: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

export async function insertWebauthnCredential(
  opts: InsertWebauthnCredentialOptions
): Promise<InsertWebauthnCredentialResult> {
  return crud.insertOne({
    userId: opts.userId,
    credentialId: opts.credentialId,
    publicKey: Buffer.from(opts.publicKey),
    counter: opts.counter,
    transports: opts.transports ?? null,
    deviceName: opts.deviceName,
    aaguid: opts.aaguid,
    createdAt: opts.issuedAt,
  });
}

// ---------------------------------------------------------------------------
// LIST ACTIVE — INLINE-RATIONALE: custom orderBy clause.
//   The factory's `listByOwnerActive` issues a plain SELECT...WHERE without
//   ordering. This surface needs `last_used_at IS NULL, last_used_at DESC`
//   so newly-enrolled-but-never-used credentials appear at the bottom of
//   the UI list — bespoke business logic not modeled by the factory.
//   Mirrors the trusted-device `listActiveTrustedDevicesByUserId` shape
//   (also inline for the same reason). Stays inline.
// ---------------------------------------------------------------------------

/**
 * Load all non-disabled WebAuthn credentials for the user, ordered by
 * `last_used_at` DESC (most recently used first; NULL last so freshly-
 * enrolled but never-used credentials appear at the bottom).
 */
export async function listActiveWebauthnCredentialsByUserId(
  userId: number
): Promise<User2faWebauthnCredential[]> {
  const rows = await adminScopedQuery('list_active_webauthn_credentials.select', async () =>
    db
      .select()
      .from(user2faWebauthnCredentials)
      .where(
        and(
          eq(user2faWebauthnCredentials.userId, userId),
          isNull(user2faWebauthnCredentials.disabledAt)
        )
      )
      .orderBy(sql`last_used_at IS NULL, last_used_at DESC`)
  );
  return rows;
}

// ---------------------------------------------------------------------------
// COUNT ACTIVE — Factory's countByOwnerActive. Used by the cap check at
// enrollment.
// ---------------------------------------------------------------------------

export async function countActiveWebauthnCredentialsByUserId(userId: number): Promise<number> {
  return crud.countByOwnerActive(userId);
}

// ---------------------------------------------------------------------------
// FIND BY CREDENTIAL ID — INLINE-RATIONALE: custom-key (credentialId) lookup
//   with a 3-way discriminated outcome (ok / disabled / not_found). The
//   factory's `findByPK` is keyed by primary key and returns a nullable row
//   without the disabled discriminator. Stays inline (codified at S103 as a
//   canonical INLINE pattern for custom-key lookups).
// Sign-in lookup keyed by base64url credential_id (UNIQUE index; O(1)).
// ---------------------------------------------------------------------------

export type FindWebauthnCredentialOutcome =
  | { kind: 'ok'; credential: User2faWebauthnCredential }
  | { kind: 'disabled'; credential: User2faWebauthnCredential }
  | { kind: 'not_found' };

/**
 * Look up a credential row by its base64url credential_id. The authenticator
 * hands this back on every assertion; the lookup is O(1) (UNIQUE index).
 */
export async function findWebauthnCredentialByCredentialId(
  credentialId: string
): Promise<FindWebauthnCredentialOutcome> {
  const rows = await adminScopedQuery('find_webauthn_credential.select', async () =>
    db
      .select()
      .from(user2faWebauthnCredentials)
      .where(eq(user2faWebauthnCredentials.credentialId, credentialId))
      .limit(1)
  );
  const row = rows[0];
  if (!row) return { kind: 'not_found' };
  if (row.disabledAt !== null && row.disabledAt !== undefined) {
    return { kind: 'disabled', credential: row };
  }
  return { kind: 'ok', credential: row };
}

// ---------------------------------------------------------------------------
// BUMP COUNTER — INLINE-RATIONALE: strict-less-than predicate counter
//   ratchet keyed by credentialId (custom-key, not pk). LOAD-BEARING
//   SECURITY: 0-affected-rows means cloned-authenticator detected per
//   WebAuthn spec. The factory has no canonical surface for this; codified
//   at S103 as bespoke per consumer. Stays inline.
// Strictly-monotonic ratchet at sign-in.
// ---------------------------------------------------------------------------

export type BumpWebauthnCredentialCounterOutcome =
  | { ok: true; affectedRows: number }
  | { ok: false; kind: 'rollback_or_disabled' }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * Atomically advance the credential's counter IF the new value is strictly
 * greater than the stored one AND the credential is still active. A 0-row
 * outcome means EITHER the credential was disabled mid-flow OR the
 * authenticator reported a counter <= stored — which is the WebAuthn-spec
 * signal for a cloned authenticator. Caller surfaces both via Sentry FATAL
 * + audit row + sign-in rejected.
 */
export async function bumpWebauthnCredentialCounter(opts: {
  credentialId: string;
  newCounter: number;
  usedAt: Date;
}): Promise<BumpWebauthnCredentialCounterOutcome> {
  let updateResult: unknown;
  try {
    updateResult = await adminScopedQuery('bump_webauthn_credential_counter.update', async () =>
      db
        .update(user2faWebauthnCredentials)
        .set({ counter: opts.newCounter, lastUsedAt: opts.usedAt })
        .where(
          and(
            eq(user2faWebauthnCredentials.credentialId, opts.credentialId),
            isNull(user2faWebauthnCredentials.disabledAt),
            sql`${user2faWebauthnCredentials.counter} < ${opts.newCounter}`
          )
        )
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
  const affectedRows = extractAffectedRows(updateResult);
  if (affectedRows === 0) {
    return { ok: false, kind: 'rollback_or_disabled' };
  }
  return { ok: true, affectedRows };
}

// ---------------------------------------------------------------------------
// SOFT DELETE — Factory's softDeleteByPK. Per-credential disable (S95
// GET-confirm + POST-redeem flow at S103).
// ---------------------------------------------------------------------------

export type SoftDeleteWebauthnCredentialOutcome =
  | { ok: true; disabledRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * Soft-delete a single credential. Includes a user-scope check (id AND
 * user_id) so a malformed request bearing another user's credential id
 * does not affect that user's row. Returns disabledRows=0 when the row
 * either doesn't exist OR belongs to a different user (caller treats both
 * as "no-op").
 */
export async function softDeleteWebauthnCredentialById(opts: {
  id: number;
  userId: number;
  disabledAt: Date;
}): Promise<SoftDeleteWebauthnCredentialOutcome> {
  return crud.softDeleteByPK({
    pk: opts.id,
    ownerId: opts.userId,
    disabledAt: opts.disabledAt,
  });
}

// ---------------------------------------------------------------------------
// HARD DELETE ALL — Factory's hardDeleteAllByOwner. GDPR cascade effect #7
// + admin force-disable.
// ---------------------------------------------------------------------------

export type DeleteAllWebauthnCredentialsOutcome =
  | { ok: true; deletedRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * Hard-DELETE ALL credentials (both active + soft-deleted) for the user.
 * Idempotent: re-running on an already-empty user returns deletedRows=0.
 * Used by:
 *   - GDPR cascade `delete_user_2fa_webauthn_credentials` effect (S102
 *     NEW; 7th ACTIVE effect; clones the S99 delete_user_2fa_recovery_codes
 *     shape).
 *   - adminForceDisable2faAction (S100 extends to 5-step atomic UPDATE
 *     clearing TOTP + recovery codes + webauthn credentials).
 */
export async function deleteAllWebauthnCredentialsByUserId(
  userId: number
): Promise<DeleteAllWebauthnCredentialsOutcome> {
  return crud.hardDeleteAllByOwner(userId);
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function extractAffectedRows(result: unknown): number {
  if (!Array.isArray(result) || result.length === 0) return 0;
  const head = result[0];
  if (!head || typeof head !== 'object' || !('affectedRows' in head)) return 0;
  const n = (head as { affectedRows?: number }).affectedRows;
  return typeof n === 'number' && n >= 0 ? n : 0;
}
