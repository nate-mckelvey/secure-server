/**
 * packages/db/src/user-2fa-email-otp-secrets.ts
 *
 * Path-AP-email-OTP-2fa-enrollment-class-N5-closure / S112 — Schema-adjacent
 * helper for the `user_2fa_email_otp_secrets` table. 21ST schema-adjacent
 * helper (was 20 after S105).
 *
 * Atomic redeem pattern (clones S95 + S97 + S98 verbatim — race-safe
 * UPDATE-then-SELECT with discriminated outcomes).
 *
 * Single-writer / single-redeemer contract:
 *   - INSERT path: enrollment Server Action (`enrollEmailOtpAction`) +
 *     sign-in send-code Server Action (`sendEmailOtpSignInCodeAction`).
 *   - UPDATE (consume) path: enrollment-verify Server Action
 *     (`verifyEmailOtpEnrollmentAction`) + sign-in verify Server Action
 *     (`verifyEmailOtpSignInAction`).
 *   - DELETE path: cleanup-tokens cron (carry-NEW-S112) + GDPR full-erasure
 *     cascade (defense-in-depth on top of FK ON DELETE CASCADE).
 *
 * Plaintext leak surface (S95 + S98 + S112 codification):
 *   The 6-digit plaintext code lives ONLY in (a) the @client/shared CSPRNG
 *   call output + (b) the action-layer call frame + (c) the outbound Resend
 *   email body + (d) the user's email inbox. NEVER in the DB row, audit_log,
 *   Sentry, or any logger. This helper only ever sees `codeHash` on INSERT
 *   and on consume; we never reverse the hash.
 */

import { adminScopedQuery } from '@client/shared';
import { and, eq, gte, isNotNull, isNull, lt } from 'drizzle-orm';

import { db, user2faEmailOtpSecrets } from './index';
import type { User2faEmailOtpSecret } from './schema';

// ---------------------------------------------------------------------------
// INSERT — called at mint-and-send time by enroll-send + signin-send actions.
// INLINE (not factory) because the canonical insert ALSO captures sentToEmail
// + expiresAt + generationBatchId which fall outside the factory's
// (userId, createdAt, updatedAt) canonical insert columns. INLINE-RATIONALE
// per S104 codification.
// ---------------------------------------------------------------------------

export interface InsertEmailOtpCodeOptions {
  /** Owning user id. */
  userId: number;
  /** SHA-256 hex of the normalized 6-digit plaintext. */
  codeHash: string;
  /** Snapshot of users.email at the moment the email was sent. */
  sentToEmail: string;
  /** Code expires (becomes unconsumable) at this moment. */
  expiresAt: Date;
  /** UUID for cross-row tracing in audit_log + Resend tags. */
  generationBatchId: string;
  /** Moment of issuance — used for createdAt. */
  issuedAt: Date;
}

export type InsertEmailOtpCodeResult =
  | { ok: true; id: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * INSERT a fresh email-OTP row. The row is pending (consumed_at IS NULL)
 * until a matching `consumeEmailOtpCodeByHash` flips it. Multiple pending
 * rows per user are allowed within the 3/hour rate-limit window — the
 * rate-limit gate at the action layer is the enforced limit, not a DB
 * constraint.
 */
export async function insertEmailOtpCode(
  opts: InsertEmailOtpCodeOptions
): Promise<InsertEmailOtpCodeResult> {
  let insertResult: unknown;
  try {
    insertResult = await adminScopedQuery('insert_email_otp_code.insert', async () =>
      db.insert(user2faEmailOtpSecrets).values({
        userId: opts.userId,
        codeHash: opts.codeHash,
        sentToEmail: opts.sentToEmail,
        generationBatchId: opts.generationBatchId,
        expiresAt: opts.expiresAt,
        createdAt: opts.issuedAt,
      })
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }

  const id = extractInsertId(insertResult);
  if (id === null) {
    return {
      ok: false,
      kind: 'persist_failed',
      error: new Error('insert_email_otp_code.no_insert_id'),
    };
  }
  return { ok: true, id };
}

// ---------------------------------------------------------------------------
// CONSUME — atomic redeem. Called at verify time by enroll-verify + signin-
// verify actions. Mirrors `redeemRecoveryCodeByHash` from S98 verbatim with
// a tighter WHERE (also requires `user_id` match + `expires_at >= now`).
// ---------------------------------------------------------------------------

export interface ConsumeEmailOtpCodeOptions {
  /** Owning user — match this for cross-user isolation. */
  userId: number;
  /** SHA-256 hex of the normalized plaintext the user submitted. */
  codeHash: string;
  /** Moment of consume. Compared against expires_at via `>= NOW`. */
  atTime: Date;
  /** Truncated client IP (/16 IPv4 or /48 IPv6) — null when header absent. */
  consumedIp: string | null;
}

export type ConsumeEmailOtpCodeOutcome =
  | { kind: 'ok'; code: User2faEmailOtpSecret }
  | { kind: 'already_consumed'; code: User2faEmailOtpSecret; previousConsumedAt: Date }
  | { kind: 'expired'; code: User2faEmailOtpSecret; expiresAt: Date }
  | { kind: 'not_found' };

/**
 * Atomic consume. UPDATEs the row WHERE
 *   user_id = ?
 *   AND code_hash = ?
 *   AND consumed_at IS NULL
 *   AND expires_at >= ?
 * (race-safe — concurrent submits pick a single winner); then SELECTs to
 * discriminate the 4 outcomes. Mirrors S95/S97/S98 verbatim with the
 * email-OTP-specific TTL guard.
 */
export async function consumeEmailOtpCodeByHash(
  opts: ConsumeEmailOtpCodeOptions
): Promise<ConsumeEmailOtpCodeOutcome> {
  // Phase 1 — atomic UPDATE.
  const updateResult = await adminScopedQuery('consume_email_otp_code.atomic_update', async () =>
    db
      .update(user2faEmailOtpSecrets)
      .set({ consumedAt: opts.atTime, consumedIp: opts.consumedIp })
      .where(
        and(
          eq(user2faEmailOtpSecrets.userId, opts.userId),
          eq(user2faEmailOtpSecrets.codeHash, opts.codeHash),
          isNull(user2faEmailOtpSecrets.consumedAt),
          gte(user2faEmailOtpSecrets.expiresAt, opts.atTime)
        )
      )
  );
  const affected = extractAffectedRows(updateResult);

  // Phase 2 — load to discriminate (NOT scoped on expires_at / consumed_at
  // so we can return the right outcome for expired and already_consumed).
  const rows = await adminScopedQuery('consume_email_otp_code.discriminate', async () =>
    db
      .select()
      .from(user2faEmailOtpSecrets)
      .where(
        and(
          eq(user2faEmailOtpSecrets.userId, opts.userId),
          eq(user2faEmailOtpSecrets.codeHash, opts.codeHash)
        )
      )
      .limit(1)
  );

  const row = rows[0];
  if (!row) return { kind: 'not_found' };

  if (affected > 0) {
    return { kind: 'ok', code: row };
  }

  // UPDATE didn't affect — discriminate the why.
  if (row.consumedAt !== null && row.consumedAt !== undefined) {
    return { kind: 'already_consumed', code: row, previousConsumedAt: row.consumedAt };
  }

  if (row.expiresAt && row.expiresAt.getTime() < opts.atTime.getTime()) {
    return { kind: 'expired', code: row, expiresAt: row.expiresAt };
  }

  // Defensive — shouldn't reach here under normal semantics.
  return { kind: 'not_found' };
}

// ---------------------------------------------------------------------------
// DELETE ALL — GDPR full-erasure cascade defense-in-depth. The FK ON DELETE
// CASCADE already drops rows when users.id is hard-deleted; this helper
// gives the cascade-effect audit trail an explicit step.
// ---------------------------------------------------------------------------

export type DeleteAllEmailOtpCodesOutcome =
  | { ok: true; deletedRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * DELETE ALL email-OTP rows for the user (any state). Idempotent: re-running
 * on an already-emptied user returns `{ ok: true, deletedRows: 0 }`.
 */
export async function deleteAllEmailOtpCodesByUserId(
  userId: number
): Promise<DeleteAllEmailOtpCodesOutcome> {
  let deleteResult: unknown;
  try {
    deleteResult = await adminScopedQuery('delete_all_email_otp_codes.delete', async () =>
      db.delete(user2faEmailOtpSecrets).where(eq(user2faEmailOtpSecrets.userId, userId))
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
  return { ok: true, deletedRows: extractAffectedRows(deleteResult) };
}

// ---------------------------------------------------------------------------
// CLEANUP — sweeps expired-unconsumed rows past 24h + consumed rows past 90d.
// Called by the future cleanup-tokens cron consumer (carry-NEW-S112 — not
// yet wired into apps/worker/src/orchestrators/cleanup-tokens.ts at S112;
// added in S113+). The helper itself is wired here so the consumer can land
// as a single-file PR when the time comes.
//
// Two separate cutoffs:
//   - `expiredCutoff` — rows whose expires_at <= this AND consumed_at IS NULL
//     (an expired code that the user never typed in; safe to drop after a
//     short retention window like 24h).
//   - `consumedCutoff` — rows whose consumed_at <= this (forensic evidence
//     past 90d is noise; the audit_log row records the consume event).
// ---------------------------------------------------------------------------

export type DeleteOldEmailOtpCodesOutcome =
  | { ok: true; deletedExpiredRows: number; deletedConsumedRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * DELETE expired-unconsumed rows older than `expiredCutoff` AND consumed
 * rows older than `consumedCutoff`. Two separate DELETEs run in sequence;
 * returns per-bucket affected counts so the cron can emit per-bucket
 * audit telemetry.
 */
export async function deleteOldEmailOtpCodes(opts: {
  expiredCutoff: Date;
  consumedCutoff: Date;
}): Promise<DeleteOldEmailOtpCodesOutcome> {
  let expiredResult: unknown;
  let consumedResult: unknown;
  try {
    expiredResult = await adminScopedQuery(
      'cleanup_tokens.user_2fa_email_otp_secrets.delete_old_expired',
      async () =>
        db
          .delete(user2faEmailOtpSecrets)
          .where(
            and(
              isNull(user2faEmailOtpSecrets.consumedAt),
              lt(user2faEmailOtpSecrets.expiresAt, opts.expiredCutoff)
            )
          )
    );
    consumedResult = await adminScopedQuery(
      'cleanup_tokens.user_2fa_email_otp_secrets.delete_old_consumed',
      async () =>
        db
          .delete(user2faEmailOtpSecrets)
          .where(
            and(
              isNotNull(user2faEmailOtpSecrets.consumedAt),
              lt(user2faEmailOtpSecrets.consumedAt, opts.consumedCutoff)
            )
          )
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
  return {
    ok: true,
    deletedExpiredRows: extractAffectedRows(expiredResult),
    deletedConsumedRows: extractAffectedRows(consumedResult),
  };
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

function extractInsertId(result: unknown): number | null {
  if (!Array.isArray(result) || result.length === 0) return null;
  const head = result[0];
  if (!head || typeof head !== 'object' || !('insertId' in head)) return null;
  const n = (head as { insertId?: number }).insertId;
  return typeof n === 'number' && n > 0 ? n : null;
}
