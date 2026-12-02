/**
 * packages/db/src/schema/audit_log.ts
 *
 * High-risk operation audit trail. Every admin-context bypass of the
 * tenant-scope enforcement (`adminScopedQuery(audit_reason, fn)`) writes
 * a row here BEFORE the bypass executes — that's the contract.
 *
 * Drafted at P0-22; lands in 0000_baseline migration at P0-25.
 *
 * Action taxonomy (`action_type`) — non-exhaustive examples:
 *   - 'auth.signin_success'           — user signed in (success path)
 *   - 'auth.signout'                  — explicit sign-out
 *   - 'admin.scoped_query_bypass'     — adminScopedQuery() invoked
 *   - 'admin.feature_flag_override'   — feature flag manually toggled
 *   - 'admin.user_impersonation'      — admin assumed another user's session
 *   - 'admin.client_data_export'      — bulk data export across tenants
 *   - 'admin.pending_action_approve'  — two-person approval queue (§23.6)
 *   - 'admin.pending_action_reject'
 *   - 'admin.pii_access'              — direct read of PII columns post-redaction window
 *   - 'admin.secret_rotated'          — a secret was rotated (see docs/runbooks/secret-rotation.md)
 *
 * `target_type` / `target_id` are loose pointers — `target_type='users'`,
 * `target_id=42` is the convention. Both are nullable for non-resource
 * actions (e.g. a flag override that affects everyone).
 *
 * `payload_json` is free-form — see action-type-specific conventions
 * documented at each writer call site.
 *
 * `audit_reason` is required when the row was written by the
 * `adminScopedQuery(reason, fn)` wrapper — that wrapper refuses to run
 * the bypass without a non-empty reason. For other writers (success
 * audit trails, sign-out events, etc.) the column is nullable.
 *
 * `redacted_at` is set by the daily cron `daily_audit_log_redaction`
 * (NOT a row-level trigger — see data-model-reference.md §triggers
 * point 3) when a row crosses the 30-day PII-redaction window.
 */

import { sql } from 'drizzle-orm';
import { mysqlTable, bigint, varchar, text, json, datetime, index } from 'drizzle-orm/mysql-core';

/**
 * @TenantScoped admin-context
 */
export const auditLog = mysqlTable(
  'audit_log',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    actionType: varchar('action_type', { length: 100 }).notNull(),

    // Nullable: pre-auth events (e.g. sign-in attempt with no resolvable
    // identity) and system-fired entries (cron, queue worker) lack an actor.
    actorUserId: bigint('actor_user_id', { mode: 'number', unsigned: true }),

    // Loose target pointer. Convention: target_type is the table name in
    // singular form ('user', 'client', 'service_order'). Both nullable —
    // a feature-flag toggle has no single target.
    targetType: varchar('target_type', { length: 50 }),
    targetId: bigint('target_id', { mode: 'number', unsigned: true }),

    payloadJson: json('payload_json').notNull(),

    // Required by the `adminScopedQuery(reason, fn)` wrapper at write time.
    // Nullable in the schema because non-bypass writers (success trails,
    // sign-out logs) don't supply one. CI lint enforces non-null at the
    // bypass call site, not at the column level.
    auditReason: text('audit_reason'),

    // S139 Path BP fix (carry-NEW-S138-audit-log-admin-trigger-createdat-default-bug):
    // server-side default via CURRENT_TIMESTAMP(3) — every INSERT that does NOT
    // explicitly set createdAt gets stamped at INSERT time by MySQL rather than
    // carrying the JS-module-load-time `new Date(0)` 1970 sentinel. Migration:
    // 0037_audit_log_created_at_default_now.sql.
    createdAt: datetime('created_at', { mode: 'date', fsp: 3 })
      .notNull()
      .default(sql`(CURRENT_TIMESTAMP(3))`),

    // Set by `daily_audit_log_redaction` cron once a row passes 30 days.
    // PII fields inside payload_json get nulled in-place; the row itself
    // stays for the action-type ledger. Null = not yet redacted.
    redactedAt: datetime('redacted_at', { mode: 'date', fsp: 3 }),
  },
  (t) => ({
    actionTypeCreatedIdx: index('audit_log_action_type_created_idx').on(t.actionType, t.createdAt),
    actorIdx: index('audit_log_actor_idx').on(t.actorUserId),
    targetIdx: index('audit_log_target_idx').on(t.targetType, t.targetId),
    createdAtIdx: index('audit_log_created_at_idx').on(t.createdAt),
    // S139 Path BP — per-resource covering composite (carry-NEW-S101).
    // Migration: 0038_audit_log_covering_index.sql. Covers the dominant
    // per-resource read pattern `WHERE target_type = ? AND target_id = ?
    // ORDER BY created_at DESC LIMIT N` driven by load-scheduler-cron-state +
    // load-orchestrator-dlq-* + future per-admin-trigger loaders.
    targetCreatedCoveringIdx: index('audit_log_target_created_covering_idx').on(
      t.targetType,
      t.targetId,
      t.createdAt,
      t.actionType
    ),
  })
);

export type AuditLog = typeof auditLog.$inferSelect;
export type NewAuditLog = typeof auditLog.$inferInsert;
