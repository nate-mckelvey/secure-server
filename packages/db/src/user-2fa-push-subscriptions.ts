/**
 * packages/db/src/user-2fa-push-subscriptions.ts
 *
 * Path-AH-push-notification-2fa / S105 — Schema-adjacent helper for the
 * `user_2fa_push_subscriptions` table. 20TH schema-adjacent helper.
 * FIFTH consumer of the S102/S103 helper-builder factory (extending the
 * S104 N=4 lock-in to N=5 at S105; same canonical surface area unchanged).
 *
 * FOURTH member of the S98 2FA enrollment class (TOTP S98 + WebAuthn S102 +
 * Trusted-device S103 + Push S105) — promotes the class abstraction from
 * "rule-of-three CONFIRMED at S103" to "PRODUCTION-CANONICAL at N=4".
 *
 * Factory-built surfaces (5 of 7):
 *   - insertOne (insertPushSubscription)
 *   - listByOwnerActive (listActivePushSubscriptionsByUserId — DEFERS to
 *     INLINE because the default ordering needs lastUsedAt DESC; see
 *     INLINE-RATIONALE below)
 *   - countByOwnerActive (countActivePushSubscriptionsByUserId)
 *   - findByPK (findPushSubscriptionById)
 *   - softDeleteByPK (softDeletePushSubscriptionById)
 *   - hardDeleteAllByOwner (deleteAllPushSubscriptionsByUserId)
 *
 * INLINE surfaces (2):
 *   - listActivePushSubscriptionsByUserId — INLINE-RATIONALE: custom orderBy
 *     `last_used_at IS NULL, last_used_at DESC` so newly-enrolled-but-never-
 *     used subscriptions appear at the bottom of the UI list. Mirrors the
 *     S102 webauthn + S103 trusted-device list patterns; codified at S104 as
 *     a canonical INLINE pattern for custom-orderBy.
 *   - softDeletePushSubscriptionByEndpoint — INLINE-RATIONALE: custom-key
 *     (endpoint) lookup for the 410 Gone branch (the push-send helper hands
 *     back the failing endpoint, not the row PK). Codified at S103 as a
 *     canonical INLINE pattern for custom-key lookups.
 *
 * Counter / monotonic ratchet: N/A — push subscriptions don't have a
 * counter (unlike webauthn). The freshness signal is lastUsedAt only.
 *
 * Single-writer / single-disabler contract:
 *   - INSERT:        verifyPushEnrollmentAction
 *   - UPDATE lastUsedAt: verifyPushAtSignInAction (success branch)
 *   - UPDATE disabled_at: confirmDisablePushSubscriptionAction (S95 GET-confirm +
 *                          POST-redeem) OR push-send 410 Gone branch (auto-
 *                          soft-delete via softDeletePushSubscriptionByEndpoint)
 *   - DELETE (hard): GDPR cascade effect #7 (S105 — 8→9 ACTIVE) +
 *                    adminForceDisable2faAction (S105 — extends from 6-step
 *                    to 7-step atomic UPDATE)
 *   - SELECT path: sign-in flow + /account/security loader
 */

import { adminScopedQuery } from '@client/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { db, user2faPushSubscriptions } from './index';
import type { User2faPushSubscription } from './schema';
import { buildCrudHelpers } from './helper-builder';

// ---------------------------------------------------------------------------
// Factory-built CRUD surface (S102 helper-builder; S105 N=5 consumer).
// 5 surfaces wired: insertOne / countByOwnerActive / findByPK /
// softDeleteByPK / hardDeleteAllByOwner. List + softDeleteByEndpoint stay
// INLINE (see INLINE-RATIONALE blocks).
// ---------------------------------------------------------------------------

const crud = buildCrudHelpers<typeof user2faPushSubscriptions, User2faPushSubscription>({
  reasonPrefix: 'user_2fa_push_subscription',
  table: user2faPushSubscriptions,
  primaryKeyColumn: user2faPushSubscriptions.id,
  softDeleteColumn: user2faPushSubscriptions.disabledAt,
  softDeleteJsKey: 'disabledAt',
  tenantColumn: user2faPushSubscriptions.userId,
  touchTimestampColumn: user2faPushSubscriptions.lastUsedAt,
  touchTimestampJsKey: 'lastUsedAt',
});

// ---------------------------------------------------------------------------
// INSERT — called at enrollment after successful test-push round-trip.
// Factory's insertOne. Note Buffer.from(opts.{p256dh,auth}Key) preserves raw
// bytes (codified PUSH-KEY-STORAGE-FORMAT: raw BLOB, never base64-encoded
// at this layer — the action-layer boundary already decoded from base64url).
// ---------------------------------------------------------------------------

export interface InsertPushSubscriptionOptions {
  userId: number;
  /** Push provider endpoint URL per RFC 8030. Stored VERBATIM. */
  endpoint: string;
  /** Raw ECDH P-256 uncompressed public key bytes (65 bytes). */
  p256dhKey: Uint8Array;
  /** Raw 16-byte auth secret. */
  authKey: Uint8Array;
  /** User-supplied device label (or auto-derived). NULL allowed. */
  deviceName: string | null;
  /** Captured UA at enrollment. NULL allowed. */
  userAgent: string | null;
  /** Moment of enrollment. */
  issuedAt: Date;
}

export type InsertPushSubscriptionResult =
  | { ok: true; id: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

export async function insertPushSubscription(
  opts: InsertPushSubscriptionOptions
): Promise<InsertPushSubscriptionResult> {
  return crud.insertOne({
    userId: opts.userId,
    endpoint: opts.endpoint,
    p256dhKey: Buffer.from(opts.p256dhKey),
    authKey: Buffer.from(opts.authKey),
    deviceName: opts.deviceName,
    userAgent: opts.userAgent,
    createdAt: opts.issuedAt,
  });
}

// ---------------------------------------------------------------------------
// LIST ACTIVE — INLINE-RATIONALE: custom orderBy clause.
//   The factory's `listByOwnerActive` issues a plain SELECT...WHERE without
//   ordering. This surface needs `last_used_at IS NULL, last_used_at DESC`
//   so newly-enrolled-but-never-used subscriptions appear at the bottom of
//   the UI list — bespoke business logic not modeled by the factory.
//   Mirrors the S102 webauthn + S103 trusted-device list patterns. Stays
//   inline per S104 codification.
// ---------------------------------------------------------------------------

/**
 * Load all non-disabled push subscriptions for the user, ordered by
 * `last_used_at` DESC (most recently used first; NULL last so freshly-
 * enrolled but never-used subscriptions appear at the bottom).
 */
export async function listActivePushSubscriptionsByUserId(
  userId: number
): Promise<User2faPushSubscription[]> {
  const rows = await adminScopedQuery('list_active_push_subscriptions.select', async () =>
    db
      .select()
      .from(user2faPushSubscriptions)
      .where(
        and(
          eq(user2faPushSubscriptions.userId, userId),
          isNull(user2faPushSubscriptions.disabledAt)
        )
      )
      .orderBy(sql`last_used_at IS NULL, last_used_at DESC`)
  );
  return rows;
}

// ---------------------------------------------------------------------------
// COUNT ACTIVE — Factory's countByOwnerActive. Used by the cap check at
// enrollment + the sign-in branch's hasPushEnrolled discriminator.
// ---------------------------------------------------------------------------

export async function countActivePushSubscriptionsByUserId(userId: number): Promise<number> {
  return crud.countByOwnerActive(userId);
}

// ---------------------------------------------------------------------------
// FIND BY PK — Factory's findByPK. Used by the per-subscription
// disable-confirm GET-confirm preview page.
// ---------------------------------------------------------------------------

export async function findPushSubscriptionById(
  id: number
): Promise<User2faPushSubscription | null> {
  return crud.findByPK(id);
}

// ---------------------------------------------------------------------------
// SOFT DELETE BY PK — Factory's softDeleteByPK. Per-subscription disable
// via the S95 GET-confirm + POST-redeem email-confirm flow.
// ---------------------------------------------------------------------------

export type SoftDeletePushSubscriptionOutcome =
  | { ok: true; disabledRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * Soft-delete a single push subscription by PK. Includes a user-scope check
 * (id AND user_id) so a malformed request bearing another user's id does
 * not affect that user's row. Returns disabledRows=0 when the row either
 * doesn't exist OR belongs to a different user.
 */
export async function softDeletePushSubscriptionById(opts: {
  id: number;
  userId: number;
  disabledAt: Date;
}): Promise<SoftDeletePushSubscriptionOutcome> {
  return crud.softDeleteByPK({
    pk: opts.id,
    ownerId: opts.userId,
    disabledAt: opts.disabledAt,
  });
}

// ---------------------------------------------------------------------------
// SOFT DELETE BY ENDPOINT — INLINE-RATIONALE: custom-key (endpoint) lookup.
//   The push-send 410 Gone branch hands back the failing endpoint URL, not
//   the row PK. Looking up the PK first then calling softDeleteByPK would
//   be a wasted round-trip. Atomic UPDATE WHERE endpoint = ? is the
//   bespoke shape. Codified at S103 as a canonical INLINE pattern for
//   custom-key updates. Stays inline.
// ---------------------------------------------------------------------------

/**
 * Soft-delete a push subscription by endpoint URL. Called from the push-send
 * helper's 410 Gone branch (410_GONE_SUBSCRIPTION_EXPIRED FOOTGUN) when the
 * provider tells us the subscription is dead. Atomic UPDATE keyed by endpoint.
 *
 * NOT user-scoped (the 410 response doesn't carry user context; the endpoint
 * is the only identifier we have at that moment). The UNIQUE constraint on
 * endpoint guarantees at most one row matches.
 */
export async function softDeletePushSubscriptionByEndpoint(opts: {
  endpoint: string;
  disabledAt: Date;
}): Promise<SoftDeletePushSubscriptionOutcome> {
  let result: unknown;
  try {
    result = await adminScopedQuery('soft_delete_push_subscription_by_endpoint.update', async () =>
      db
        .update(user2faPushSubscriptions)
        .set({ disabledAt: opts.disabledAt })
        .where(
          and(
            eq(user2faPushSubscriptions.endpoint, opts.endpoint),
            isNull(user2faPushSubscriptions.disabledAt)
          )
        )
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
  return { ok: true, disabledRows: extractAffectedRows(result) };
}

// ---------------------------------------------------------------------------
// MARK CONFIRMED — INLINE-RATIONALE: bespoke single-column UPDATE that
//   doesn't match any factory surface at HELPER_BUILDER_VERSION=1.
//
//   The factory exposes:
//     - softDeleteByPK   → sets the SOFT-DELETE column (disabled_at);
//                           wrong target column.
//     - touchLastUsedAt  → sets a NON-soft-delete column (last_used_at) but
//                           does NOT include the ownerId / active-filter
//                           predicate; the user-scope check is load-bearing
//                           here (we cannot let user A confirm user B's
//                           subscription via a forged subscription_id).
//
//   Adding a generalised `markByPK({ pk, ownerId, set, requireActive })`
//   surface to the factory would bloat it without a second consumer — the
//   `confirmed_at` column is push-2FA-specific and unlikely to be reused
//   verbatim by another 2FA enrollment class member. Kept INLINE per S104
//   FACTORY-FORCE-FIT FOOTGUN. Codified as the 8th schema-adjacent helper
//   that stays bespoke alongside softDeleteByEndpoint.
//
//   Single-writer contract:
//     - UPDATE confirmed_at: verifyPushTestAtEnrollmentAction (S107 — sole
//       caller; INSERT path leaves confirmed_at NULL; the test-push round-
//       trip is what flips it).
//   Active-filter: WHERE disabled_at IS NULL — we don't resurrect soft-
//     deleted rows by marking them confirmed.
// ---------------------------------------------------------------------------

export type MarkPushSubscriptionConfirmedOutcome =
  | { ok: true; kind: 'confirmed'; affectedRows: 1 }
  | { ok: true; kind: 'not_found_or_cross_user_or_disabled'; affectedRows: 0 }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * Mark a push subscription's `confirmed_at` column with the moment the user
 * tapped the matching number on their test-push enrollment round-trip.
 * S107 — sole caller is `verifyPushTestAtEnrollmentAction`.
 *
 * Discriminated outcome:
 *   - `confirmed` (affectedRows=1): the row existed + belonged to userId +
 *     was not disabled — UPDATE landed.
 *   - `not_found_or_cross_user_or_disabled` (affectedRows=0): the row was
 *     missing OR belonged to another user OR was soft-deleted. We collapse
 *     these into a single outcome on purpose — the caller MUST NOT reveal
 *     to the user which case it was (cross-user-existence leak).
 *
 * Idempotency: re-running with the same {id, userId, confirmedAt} on an
 * already-confirmed row UPDATEs the column (overwriting confirmed_at). The
 * action layer is the right place to decide whether to retry — the helper
 * is intentionally not idempotent at the row level.
 */
export async function markPushSubscriptionConfirmed(opts: {
  id: number;
  userId: number;
  confirmedAt: Date;
}): Promise<MarkPushSubscriptionConfirmedOutcome> {
  let result: unknown;
  try {
    result = await adminScopedQuery('mark_push_subscription_confirmed.update', async () =>
      db
        .update(user2faPushSubscriptions)
        .set({ confirmedAt: opts.confirmedAt })
        .where(
          and(
            eq(user2faPushSubscriptions.id, opts.id),
            eq(user2faPushSubscriptions.userId, opts.userId),
            isNull(user2faPushSubscriptions.disabledAt)
          )
        )
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
  const affectedRows = extractAffectedRows(result);
  if (affectedRows === 1) {
    return { ok: true, kind: 'confirmed', affectedRows: 1 };
  }
  return { ok: true, kind: 'not_found_or_cross_user_or_disabled', affectedRows: 0 };
}

// ---------------------------------------------------------------------------
// HARD DELETE ALL — Factory's hardDeleteAllByOwner. GDPR cascade effect #7
// (S105 — 8→9 ACTIVE) + admin force-disable (S105 — 6-step → 7-step).
// ---------------------------------------------------------------------------

export type DeleteAllPushSubscriptionsOutcome =
  | { ok: true; deletedRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * Hard-DELETE ALL subscriptions (both active + soft-deleted) for the user.
 * Idempotent: re-running on an already-empty user returns deletedRows=0.
 * Used by:
 *   - GDPR cascade `delete_user_2fa_push_subscriptions` effect (S105 NEW;
 *     8→9 ACTIVE effects; clones the S102 webauthn + S103 trusted-device
 *     hard-delete shape).
 *   - adminForceDisable2faAction (S105 extends from 6-step to 7-step atomic
 *     UPDATE clearing TOTP + recovery codes + webauthn + trusted devices +
 *     push subscriptions).
 */
export async function deleteAllPushSubscriptionsByUserId(
  userId: number
): Promise<DeleteAllPushSubscriptionsOutcome> {
  return crud.hardDeleteAllByOwner(userId);
}

// ---------------------------------------------------------------------------
// TOUCH last_used_at — Factory's touchLastUsedAt. Called from the sign-in
// verify success branch to record the most-recent successful push round-trip.
// ---------------------------------------------------------------------------

export type TouchPushSubscriptionOutcome =
  | { ok: true; touchedRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

export async function touchPushSubscriptionLastUsedAt(opts: {
  id: number;
  usedAt: Date;
}): Promise<TouchPushSubscriptionOutcome> {
  return crud.touchLastUsedAt({ pk: opts.id, usedAt: opts.usedAt });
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
