/**
 * packages/db/src/user-2fa-recovery-codes.ts
 *
 * P15-65f-user-facing-2fa / S98 — Schema-adjacent helper for the
 * `user_2fa_recovery_codes` table. 12TH schema-adjacent helper. Closes
 * carry-88 (in tandem with user-2fa-secrets.ts).
 *
 * Atomic redeem pattern (clones S95 + S97 verbatim — race-safe
 * UPDATE-then-SELECT with discriminated outcomes).
 *
 * Single-writer / single-redeemer contract:
 *   - INSERT batch path: ONLY the enrollment Server Action
 *     (verifyTwoFactorEnrollmentAction) AND the regenerate-codes confirm
 *     Server Action (confirmRegenerateRecoveryCodesAction).
 *   - UPDATE (redeem) path: ONLY verifyTwoFactorAtSignInAction's
 *     recovery-code branch.
 *   - DELETE path: confirmRegenerateRecoveryCodesAction deletes ALL
 *     unused rows for the user before inserting the new batch.
 *
 * Plaintext leak surface (S95 + S98 codification):
 *   Plaintext codes NEVER persist to audit_log / Sentry / logger. The
 *   helper only ever sees code_hash. The audit_log payload on
 *   `user.two_factor.recovery_code_used` records `codeId` +
 *   `remainingUnusedCount` + `truncatedIp` — plaintext is dropped by
 *   the action layer immediately after the redeem.
 */

import { adminScopedQuery } from '@client/shared';
import { and, eq, isNotNull, isNull, lt } from 'drizzle-orm';
import { count } from 'drizzle-orm';

import { db, user2faRecoveryCodes } from './index';
import type { User2faRecoveryCode } from './schema';

// ---------------------------------------------------------------------------
// INSERT BATCH — called at enrollment + regenerate.
// ---------------------------------------------------------------------------

export interface InsertRecoveryCodeBatchEntry {
  /** SHA-256 hex of the normalized plaintext code (12 base32 chars). */
  codeHash: string;
}

export interface InsertRecoveryCodeBatchOptions {
  userId: number;
  /** UUID grouping the 10 codes from this enrollment/regenerate event. */
  generationBatchId: string;
  /** Moment of issuance. */
  issuedAt: Date;
  /** Hashes of all 10 codes. The order is preserved in the INSERT. */
  entries: InsertRecoveryCodeBatchEntry[];
}

export type InsertRecoveryCodeBatchResult =
  | { ok: true; insertedRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * INSERT 10 hashed recovery codes in a single batch. Per the schema's
 * UNIQUE (code_hash) constraint, duplicate hashes within the batch (or
 * across users — vanishingly improbable at 60-bit entropy) cause the
 * INSERT to fail with ER_DUP_ENTRY. Caller surfaces as
 * RecoveryCodesPersistFailedError.
 */
export async function insertRecoveryCodeBatch(
  opts: InsertRecoveryCodeBatchOptions
): Promise<InsertRecoveryCodeBatchResult> {
  if (opts.entries.length === 0) {
    return {
      ok: false,
      kind: 'persist_failed',
      error: new Error('insert_recovery_code_batch.empty_entries'),
    };
  }

  const rowsToInsert = opts.entries.map((entry) => ({
    userId: opts.userId,
    codeHash: entry.codeHash,
    generationBatchId: opts.generationBatchId,
    issuedAt: opts.issuedAt,
    createdAt: opts.issuedAt,
  }));

  let insertResult: unknown;
  try {
    insertResult = await adminScopedQuery('insert_recovery_code_batch.insert', async () =>
      db.insert(user2faRecoveryCodes).values(rowsToInsert)
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }

  return { ok: true, insertedRows: extractAffectedRows(insertResult) || rowsToInsert.length };
}

// ---------------------------------------------------------------------------
// REDEEM — called by verifyTwoFactorAtSignInAction (recovery-code branch).
// ---------------------------------------------------------------------------

export interface RedeemRecoveryCodeOptions {
  /** SHA-256 hex of the normalized plaintext the user supplied. */
  codeHash: string;
  /** Moment of redeem. */
  usedAt: Date;
  /** Truncated client IP (/16 IPv4 or /48 IPv6) — null when header absent. */
  usedIp: string | null;
}

export type RedeemRecoveryCodeOutcome =
  | { kind: 'ok'; code: User2faRecoveryCode }
  | { kind: 'already_used'; code: User2faRecoveryCode; previousUsedAt: Date }
  | { kind: 'not_found' };

/**
 * Atomic redeem. UPDATEs the row WHERE code_hash = ? AND used_at IS NULL
 * (race-safe — concurrent redeems pick a winner; only the first affects
 * the row); then SELECTs to discriminate. Mirrors S95 + S97 verbatim.
 *
 * NOTE: there is no `expires_at` on recovery codes — they're valid until
 * used OR until the user regenerates (which DELETEs unused rows).
 */
export async function redeemRecoveryCodeByHash(
  opts: RedeemRecoveryCodeOptions
): Promise<RedeemRecoveryCodeOutcome> {
  // Phase 1 — atomic UPDATE.
  const updateResult = await adminScopedQuery('redeem_recovery_code.atomic_update', async () =>
    db
      .update(user2faRecoveryCodes)
      .set({ usedAt: opts.usedAt, usedIp: opts.usedIp })
      .where(
        and(eq(user2faRecoveryCodes.codeHash, opts.codeHash), isNull(user2faRecoveryCodes.usedAt))
      )
  );
  const affected = extractAffectedRows(updateResult);

  // Phase 2 — load to discriminate.
  const rows = await adminScopedQuery('redeem_recovery_code.discriminate', async () =>
    db
      .select()
      .from(user2faRecoveryCodes)
      .where(eq(user2faRecoveryCodes.codeHash, opts.codeHash))
      .limit(1)
  );

  const row = rows[0];
  if (!row) return { kind: 'not_found' };

  if (affected > 0) {
    return { kind: 'ok', code: row };
  }

  // UPDATE didn't affect — discriminate the why.
  if (row.usedAt !== null && row.usedAt !== undefined) {
    return { kind: 'already_used', code: row, previousUsedAt: row.usedAt };
  }

  // Defensive — shouldn't reach here under normal semantics.
  return { kind: 'not_found' };
}

// ---------------------------------------------------------------------------
// COUNT UNUSED — called after a redeem to populate the audit-row payload
// (remainingUnusedCount) + to detect the 'exhausted' email trigger.
// ---------------------------------------------------------------------------

/**
 * Count unused recovery codes for the user. Returns a non-negative integer.
 */
export async function countUnusedRecoveryCodesByUserId(userId: number): Promise<number> {
  const rows = await adminScopedQuery('count_unused_recovery_codes.select', async () =>
    db
      .select({ n: count() })
      .from(user2faRecoveryCodes)
      .where(and(eq(user2faRecoveryCodes.userId, userId), isNull(user2faRecoveryCodes.usedAt)))
  );

  const head = rows[0];
  if (!head || typeof head.n !== 'number') return 0;
  return head.n;
}

// ---------------------------------------------------------------------------
// DELETE UNUSED — called by confirmRegenerateRecoveryCodesAction before
// INSERTing a fresh batch. Used codes are retained for audit.
// ---------------------------------------------------------------------------

export type DeleteUnusedRecoveryCodesOutcome =
  | { ok: true; deletedRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * DELETE all unused recovery codes for the user (used_at IS NULL).
 * Used rows (used_at IS NOT NULL) are NEVER deleted — they're the
 * forensic trail. Caller (regenerate-codes confirm action) then
 * INSERTs a fresh batch.
 */
export async function deleteUnusedRecoveryCodesByUserId(
  userId: number
): Promise<DeleteUnusedRecoveryCodesOutcome> {
  let deleteResult: unknown;
  try {
    deleteResult = await adminScopedQuery('delete_unused_recovery_codes.delete', async () =>
      db
        .delete(user2faRecoveryCodes)
        .where(and(eq(user2faRecoveryCodes.userId, userId), isNull(user2faRecoveryCodes.usedAt)))
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
  return { ok: true, deletedRows: extractAffectedRows(deleteResult) };
}

// ---------------------------------------------------------------------------
// DELETE ALL — S99 NEW. Called by the GDPR-erasure cascade. Distinct from
// deleteUnusedRecoveryCodesByUserId (no `isNull(used_at)` filter) so used
// rows are ALSO dropped under Article 17 right-to-erasure.
//
// Rationale per S99 Q4 sign-off: used codes carry code_hash + used_ip
// (PII-adjacent). Dropping the whole batch on erasure preserves the GDPR
// contract; the audit_log row's `codeId` field becomes a dangling reference
// (the canonical pattern for soft-deleted-user references per S91 codification).
// ---------------------------------------------------------------------------

export type DeleteAllRecoveryCodesOutcome =
  | { ok: true; deletedRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * DELETE ALL recovery codes for the user (both used + unused). Called by
 * the GDPR-erasure cascade's `delete_user_2fa_recovery_codes` effect.
 *
 * Idempotent: re-running on an already-emptied user returns
 * `{ ok: true, deletedRows: 0 }` — the WHERE clause naturally filters to 0
 * rows on retry. The GDPR cascade can be safely re-attempted.
 */
export async function deleteAllRecoveryCodesByUserId(
  userId: number
): Promise<DeleteAllRecoveryCodesOutcome> {
  let deleteResult: unknown;
  try {
    deleteResult = await adminScopedQuery('delete_all_recovery_codes.delete', async () =>
      db.delete(user2faRecoveryCodes).where(eq(user2faRecoveryCodes.userId, userId))
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
  return { ok: true, deletedRows: extractAffectedRows(deleteResult) };
}

// ---------------------------------------------------------------------------
// CLEANUP — S100 NEW. Called by the apps/worker cleanup-tokens orchestrator
// (carry-94 closure). DELETEs USED recovery code rows whose used_at is older
// than the cutoff. Unused rows (used_at IS NULL) are NEVER candidates —
// they're the live recovery codes the user could still redeem.
//
// Idempotent: re-run with no new ancient-used rows affects 0 rows.
// Retention window per S100 Q-batch sign-off:
//   CLEANUP_TOKENS_RECOVERY_CODES_RETENTION_DAYS = 365 days
//
// Rationale for the 365d window (LONGER than 90d for the token tables):
//   Used recovery codes are the ONLY forensic evidence that a code was
//   consumed. Keeping them for a year preserves the audit trail across a
//   typical compliance reporting cadence. Past 365d the rows are noise
//   (the audit_log row records the redeem event with codeId pointer; the
//   dangling reference is the canonical pattern per S91 codification).
//
// CROSS-FLOW NOTE (S99 codification): recovery codes can be redeemed via
// either /auth/2fa (sign-in path) OR /account/security/2fa/disable/confirm
// (disable path). Both flows route through redeemRecoveryCodeByHash which
// sets used_at + used_ip. This DELETE doesn't care which surface consumed
// the code — once used + 365d elapsed, the row is eligible.
// ---------------------------------------------------------------------------

export type DeleteOldUsedRecoveryCodesOutcome =
  | { ok: true; deletedRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * DELETE user_2fa_recovery_codes rows that have been used AND whose used_at
 * is older than `cutoff`. Pure idempotent batch DELETE.
 *
 * Test parity assertions:
 *   - Returns deletedRows=N for N matching rows.
 *   - Returns deletedRows=0 on idempotent retry.
 *   - DOES NOT touch rows with used_at IS NULL (live unredeemed codes).
 *   - DOES NOT touch rows with used_at >= cutoff (recent forensic evidence).
 */
export async function deleteOldUsedRecoveryCodesOlderThan(opts: {
  cutoff: Date;
}): Promise<DeleteOldUsedRecoveryCodesOutcome> {
  let deleteResult: unknown;
  try {
    deleteResult = await adminScopedQuery(
      'cleanup_tokens.user_2fa_recovery_codes.delete_old_used',
      async () =>
        db
          .delete(user2faRecoveryCodes)
          .where(
            and(
              isNotNull(user2faRecoveryCodes.usedAt),
              lt(user2faRecoveryCodes.usedAt, opts.cutoff)
            )
          )
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
  return { ok: true, deletedRows: extractAffectedRows(deleteResult) };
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
