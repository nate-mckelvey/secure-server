/**
 * packages/scheduler-jobs/src/handlers/daily-audit-log-redaction.ts
 *
 * S144 Path BU — 9th scheduler cron handler; 4th in-place instance of the
 * SCHEDULER-CRON-MUTATION-SUB-CLASS (rule-of-three already CONFIRMED at S143;
 * this is the in-place validation). Closes the audit_log redaction gap
 * documented at packages/db/src/schema/audit_log.ts:32-37 since P0-22.
 *
 * Schedule: 04:00 ET daily (registered in packages/shared/src/scheduled-cron-
 * jobs.ts). Offset from existing 02:30 ET cleanup-tokens + 03:00 ET legacy-
 * blog-archive-refresh to spread DB load. Blast-radius: 'low' (DB-side
 * UPDATE-per-row only — no external comms; soft-fails leave rows intact).
 *
 * Per-tick behavior (S134 single-completion-row codification +
 * KEY-MATERIAL-LOGGING-STYLE-DEFENSE per S88/S106-S143):
 *
 *   1. Compute cutoff = NOW - 30 days. Rows with created_at < cutoff AND
 *      redacted_at IS NULL are eligible. Window decision codified Q2 at S144.
 *   2. SELECT eligible rows ORDER BY id ASC LIMIT 500 (S101 batch shape).
 *      Smallest-id-first guarantees forward progress across ticks (a tick
 *      that fails on row N+1 still processed rows 1..N first).
 *   3. For each row: look up the redaction rule via findRedactionRule(action_type).
 *      - Missing rule → INCREMENT rulesMissingCount + skip the row. The row
 *        stays unredacted (redacted_at stays NULL) so the NEXT tick after a
 *        registry update will pick it up. ALSO write a one-time
 *        cron.daily_audit_log_redaction.rule_missing audit row per UNIQUE
 *        missing action_type (deduped via a per-tick Set).
 *      - Rule present → apply redactPayloadJson + redactAuditReason; UPDATE
 *        audit_log SET payload_json=?, audit_reason=?, redacted_at=NOW
 *        WHERE id=? AND redacted_at IS NULL. The IS-NULL guard makes the
 *        UPDATE idempotent + race-safe vs any future concurrent admin-side
 *        redaction trigger.
 *   4. Write ONE cron.daily_audit_log_redaction.completed audit row with
 *      payload {rowsScanned, rowsRedacted, rulesMissingCount, durationMs,
 *      batchLimit, cutoffIso, anyRulesMissing}.
 *   5. Soft-fail semantics: DB error mid-tick → write
 *      cron.daily_audit_log_redaction.failed audit row + return (no throw to
 *      dispatcher). Next tick retries from wherever the prior tick left off
 *      (the UPDATE is idempotent + race-safe).
 *
 * Idempotency:
 *   The per-row `WHERE id=? AND redacted_at IS NULL` clause makes each
 *   UPDATE a no-op if the row was already redacted (e.g. by a concurrent
 *   admin trigger). Re-running the cron on the same window is safe.
 *
 * Why per-row UPDATEs (not a bulk UPDATE):
 *   The redaction rule depends on action_type, which varies row-to-row.
 *   A bulk UPDATE would require a giant CASE expression OR multiple
 *   action_type-narrowed UPDATEs. Per-row keeps the logic local + the
 *   per-row idempotency trivial; the LIMIT 500 bounds the tick duration.
 *
 * Pure exports for direct unit testing:
 *   - computeRedactionCutoff(now, windowDays) — pure date math
 *   - applyRedactionToRow(row, rule) — pure transform; returns the
 *     payload + audit_reason + anyKeysRedacted flag the handler will write
 *   - truncateErrorMessage(raw) — 500-char bound + (truncated) marker
 *     (mirrors S143 legacy-blog-archive-refresh shape for stable diff stat)
 *
 * NO 'server-only' IMPORT (S63 codification — apps/scheduler is NOT a
 * Next.js process). The handler is invokable via apps/scheduler natural
 * tick OR via the /admin/scheduler-crons trigger-now Server Action (S135
 * + S137 dispatch shape).
 */

import {
  adminScopedQuery,
  findRedactionRule,
  logger,
  redactAuditReason,
  redactPayloadJson,
  type AuditLogRedactionRule,
} from '@client/shared';
import { auditLog as auditLogTable, db } from '@client/db';
import { and, asc, eq, isNull, lt } from 'drizzle-orm';

/** Days kept before PII redaction fires. Q2=(a) at S144 sign-off. */
export const REDACTION_WINDOW_DAYS = 30;
/** Per-tick row limit. Q3=(a) at S144 sign-off (mirrors S101 shape). */
export const REDACTION_BATCH_LIMIT = 500;
/** Error message truncation cap (matches S140/S143). */
export const ERROR_MESSAGE_TRUNCATE_CHARS = 500;

/** Pure: cutoff date for "row is past the redaction window". */
export function computeRedactionCutoff(now: Date, windowDays: number): Date {
  return new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);
}

/** Pure: bound a message to 500 chars + (truncated) marker. */
export function truncateErrorMessage(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const s = String(raw);
  if (s.length <= ERROR_MESSAGE_TRUNCATE_CHARS) return s;
  return `${s.slice(0, ERROR_MESSAGE_TRUNCATE_CHARS)}… (truncated)`;
}

export interface AuditLogRowForRedaction {
  id: number;
  actionType: string;
  payloadJson: unknown;
  auditReason: string | null;
}

export interface ApplyRedactionResult {
  rule: AuditLogRedactionRule;
  newPayloadJson: unknown;
  newAuditReason: string | null;
  /** True if EITHER payload or audit_reason was mutated. */
  anyMutation: boolean;
}

/**
 * Pure: compute the post-redaction payload + audit_reason for a single
 * audit_log row given its action_type's rule. Does NOT write to the DB.
 */
export function applyRedactionToRow(
  row: AuditLogRowForRedaction,
  rule: AuditLogRedactionRule
): ApplyRedactionResult {
  const payloadResult = redactPayloadJson(row.payloadJson, rule);
  const reasonResult = redactAuditReason(row.auditReason, rule);
  return {
    rule,
    newPayloadJson: payloadResult.redacted,
    newAuditReason: reasonResult.redacted,
    anyMutation: payloadResult.anyKeysRedacted || reasonResult.replaced,
  };
}

interface CompletionPayload {
  rowsScanned: number;
  rowsRedacted: number;
  rowsWithMutation: number;
  rulesMissingCount: number;
  uniqueMissingPrefixes: number;
  durationMs: number;
  batchLimit: number;
  cutoffIso: string;
}

async function writeCompletionAudit(opts: {
  outcome: 'ok' | 'failed';
  payload: CompletionPayload;
  errorMessage: string | null;
  now: Date;
}): Promise<void> {
  const actionType =
    opts.outcome === 'ok'
      ? 'cron.daily_audit_log_redaction.completed'
      : 'cron.daily_audit_log_redaction.failed';
  await adminScopedQuery(`${actionType}.audit_write`, async () =>
    db.insert(auditLogTable).values({
      actionType,
      actorUserId: null,
      targetType: 'system',
      targetId: null,
      payloadJson: {
        ...opts.payload,
        outcome: opts.outcome,
        errorMessage: truncateErrorMessage(opts.errorMessage),
      },
      auditReason:
        opts.outcome === 'ok'
          ? `Daily audit-log redaction completed at ${opts.now.toISOString()} (scanned=${opts.payload.rowsScanned} redacted=${opts.payload.rowsRedacted} rulesMissing=${opts.payload.rulesMissingCount} durationMs=${opts.payload.durationMs})`
          : `Daily audit-log redaction FAILED at ${opts.now.toISOString()} (durationMs=${opts.payload.durationMs}); rows past the window remain unredacted until next tick`,
      createdAt: opts.now,
    })
  );
}

async function writeRuleMissingAudit(opts: { actionType: string; now: Date }): Promise<void> {
  await adminScopedQuery('cron.daily_audit_log_redaction.rule_missing.audit_write', async () =>
    db.insert(auditLogTable).values({
      actionType: 'cron.daily_audit_log_redaction.rule_missing',
      actorUserId: null,
      targetType: 'system',
      targetId: null,
      payloadJson: { missingActionType: opts.actionType },
      auditReason: `Audit-log redaction skipped rows with action_type='${opts.actionType}' — registry rule missing. Update packages/shared/src/audit-log-redaction-rules.ts and the row will be redacted on the next tick.`,
      createdAt: opts.now,
    })
  );
}

export interface RunDailyAuditLogRedactionOpts {
  /** Override "now" for deterministic tests. */
  now?: Date;
  /** Override the batch limit (tests use small values to exercise paging). */
  batchLimit?: number;
  /** Override the redaction window in days (tests use 0 to include all rows). */
  windowDays?: number;
}

/**
 * Entry point invoked by @client/scheduler-jobs dispatch + the admin
 * /admin/scheduler-crons trigger-now Server Action. Soft-fails on any DB
 * error per Q4-equivalent decision (Wave 1 sign-off). Never throws.
 */
export async function runDailyAuditLogRedaction(): Promise<void> {
  return runDailyAuditLogRedactionImpl({});
}

export async function runDailyAuditLogRedactionImpl(
  opts: RunDailyAuditLogRedactionOpts
): Promise<void> {
  const now = opts.now ?? new Date();
  const batchLimit = opts.batchLimit ?? REDACTION_BATCH_LIMIT;
  const windowDays = opts.windowDays ?? REDACTION_WINDOW_DAYS;
  const cutoff = computeRedactionCutoff(now, windowDays);
  const startedAt = Date.now();

  let rowsScanned = 0;
  let rowsRedacted = 0;
  let rowsWithMutation = 0;
  let rulesMissingCount = 0;
  const missingPrefixesSeen = new Set<string>();

  let rows: AuditLogRowForRedaction[];
  try {
    rows = await adminScopedQuery('cron.daily_audit_log_redaction.select_eligible', async () =>
      db
        .select({
          id: auditLogTable.id,
          actionType: auditLogTable.actionType,
          payloadJson: auditLogTable.payloadJson,
          auditReason: auditLogTable.auditReason,
        })
        .from(auditLogTable)
        .where(and(isNull(auditLogTable.redactedAt), lt(auditLogTable.createdAt, cutoff)))
        .orderBy(asc(auditLogTable.id))
        .limit(batchLimit)
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('cron.daily_audit_log_redaction.select_failed', {
      error: truncateErrorMessage(msg),
    });
    try {
      await writeCompletionAudit({
        outcome: 'failed',
        payload: {
          rowsScanned: 0,
          rowsRedacted: 0,
          rowsWithMutation: 0,
          rulesMissingCount: 0,
          uniqueMissingPrefixes: 0,
          durationMs: Date.now() - startedAt,
          batchLimit,
          cutoffIso: cutoff.toISOString(),
        },
        errorMessage: `select: ${msg}`,
        now,
      });
    } catch (auditErr) {
      logger.error('cron.daily_audit_log_redaction.failed.audit_write_failed', {
        error: auditErr instanceof Error ? auditErr.message : String(auditErr),
      });
    }
    return;
  }

  rowsScanned = rows.length;

  for (const row of rows) {
    const rule = findRedactionRule(row.actionType);
    if (rule === null) {
      rulesMissingCount += 1;
      if (!missingPrefixesSeen.has(row.actionType)) {
        missingPrefixesSeen.add(row.actionType);
        try {
          await writeRuleMissingAudit({ actionType: row.actionType, now });
        } catch (auditErr) {
          logger.error('cron.daily_audit_log_redaction.rule_missing.audit_write_failed', {
            actionType: row.actionType,
            error: auditErr instanceof Error ? auditErr.message : String(auditErr),
          });
        }
      }
      continue;
    }

    const result = applyRedactionToRow(row, rule);

    try {
      await adminScopedQuery('cron.daily_audit_log_redaction.redact_row', async () =>
        db
          .update(auditLogTable)
          .set({
            payloadJson: result.newPayloadJson,
            auditReason: result.newAuditReason,
            redactedAt: now,
          })
          .where(and(eq(auditLogTable.id, row.id), isNull(auditLogTable.redactedAt)))
      );
      rowsRedacted += 1;
      if (result.anyMutation) rowsWithMutation += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('cron.daily_audit_log_redaction.update_failed', {
        rowId: row.id,
        actionType: row.actionType,
        error: truncateErrorMessage(msg),
      });
      try {
        await writeCompletionAudit({
          outcome: 'failed',
          payload: {
            rowsScanned,
            rowsRedacted,
            rowsWithMutation,
            rulesMissingCount,
            uniqueMissingPrefixes: missingPrefixesSeen.size,
            durationMs: Date.now() - startedAt,
            batchLimit,
            cutoffIso: cutoff.toISOString(),
          },
          errorMessage: `update id=${row.id}: ${msg}`,
          now,
        });
      } catch (auditErr) {
        logger.error('cron.daily_audit_log_redaction.failed.audit_write_failed', {
          error: auditErr instanceof Error ? auditErr.message : String(auditErr),
        });
      }
      return;
    }
  }

  try {
    await writeCompletionAudit({
      outcome: 'ok',
      payload: {
        rowsScanned,
        rowsRedacted,
        rowsWithMutation,
        rulesMissingCount,
        uniqueMissingPrefixes: missingPrefixesSeen.size,
        durationMs: Date.now() - startedAt,
        batchLimit,
        cutoffIso: cutoff.toISOString(),
      },
      errorMessage: null,
      now,
    });
  } catch (auditErr) {
    logger.error('cron.daily_audit_log_redaction.completed.audit_write_failed', {
      error: auditErr instanceof Error ? auditErr.message : String(auditErr),
    });
  }

  logger.info('cron.daily_audit_log_redaction.completed', {
    rowsScanned,
    rowsRedacted,
    rowsWithMutation,
    rulesMissingCount,
    uniqueMissingPrefixes: missingPrefixesSeen.size,
    durationMs: Date.now() - startedAt,
    cutoffIso: cutoff.toISOString(),
  });
}
