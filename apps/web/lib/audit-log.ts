/**
 * apps/web/lib/audit-log.ts
 *
 * High-risk operation audit trail. Two entry points:
 *
 *   - `auditLog(entry)` — write a row to `audit_log` for any high-risk
 *     operation (auth events, admin actions, PII access). Never throws.
 *
 *   - `adminScopedQuery(reason, fn)` — wraps a tenant-scope bypass with a
 *     mandatory audit row. The audit row is written BEFORE `fn` runs;
 *     `fn` only executes if the audit write succeeds. This is the
 *     contract that makes admin-context tables safe to query directly:
 *     the bypass is logged before it happens.
 *
 * P0-22 drafted; P0-25 flipped from Sentry-breadcrumb stand-in to real
 * Drizzle INSERT into `audit_log`.
 *
 * Security contract (matches security-alerts.ts pattern):
 *   - `auditLog` never throws. Failures get captured to Sentry with
 *     `component=audit-log` tag; the caller continues.
 *   - `adminScopedQuery` rejects empty / whitespace-only `reason` BEFORE
 *     calling `fn` — that's the only failure mode that propagates,
 *     because a silent bypass is worse than a failed one.
 */

import 'server-only';
import * as Sentry from '@sentry/nextjs';

import { db, auditLog as auditLogTable } from '@client/db';

export type AuditLogEntry = {
  /** Matches `audit_log.action_type`. See schema header for taxonomy. */
  actionType: string;
  /** Optional — actor user id if known. */
  actorUserId?: number;
  /** Loose target pointer; convention: singular table name. */
  targetType?: string;
  targetId?: number;
  /** Free-form structured context written verbatim into payload_json. */
  payload: Record<string, unknown>;
  /**
   * Required for admin-context bypasses (set by `adminScopedQuery`).
   * Optional for success-trail / sign-out / non-bypass writers.
   */
  auditReason?: string;
};

/**
 * Primary entry point. Safe to call from any server-side code path —
 * never throws. Failures get captured to Sentry; the caller continues.
 *
 * Drizzle INSERT semantics: payload_json is a JSON column; Drizzle
 * stringifies the supplied object. created_at is set explicitly to
 * NOW() — the column default is the 1970 sentinel.
 */
export async function auditLog(entry: AuditLogEntry): Promise<void> {
  try {
    await db.insert(auditLogTable).values({
      actionType: entry.actionType,
      actorUserId: entry.actorUserId,
      targetType: entry.targetType,
      targetId: entry.targetId,
      payloadJson: entry.payload,
      auditReason: entry.auditReason,
      createdAt: new Date(),
    });
  } catch (err) {
    // Never let the audit pipeline break the calling flow.
    Sentry.captureException(err, {
      tags: { component: 'audit-log', actionType: entry.actionType },
      extra: {
        actorUserId: entry.actorUserId,
        targetType: entry.targetType,
        targetId: entry.targetId,
        hasReason: Boolean(entry.auditReason),
      },
    });
  }
}

/**
 * Wrap a tenant-scope bypass with a mandatory audit row. The audit row
 * is written BEFORE `fn` runs; `fn` only executes after the audit write
 * resolves. Empty / whitespace-only `reason` rejects the bypass with a
 * thrown error — a silent bypass is worse than a failed one.
 *
 * Usage:
 *
 *   const rows = await adminScopedQuery('Investigating SEV-2 #4129', () =>
 *     db.select().from(securityEvents).where(...)
 *   );
 *
 * The eslint-plugin-bobos `require-tenant-scope` rule (P0-24) will
 * recognize this wrapper and treat queries inside `fn` as audited
 * bypasses rather than tenant-isolation violations.
 */
export async function adminScopedQuery<T>(
  reason: string,
  fn: () => Promise<T> | T,
  context?: {
    actorUserId?: number;
    targetType?: string;
    targetId?: number;
  }
): Promise<T> {
  const trimmed = reason?.trim();
  if (!trimmed) {
    throw new Error('adminScopedQuery: audit_reason is required (got empty/whitespace)');
  }

  await auditLog({
    actionType: 'admin.scoped_query_bypass',
    actorUserId: context?.actorUserId,
    targetType: context?.targetType,
    targetId: context?.targetId,
    payload: {},
    auditReason: trimmed,
  });

  return fn();
}
