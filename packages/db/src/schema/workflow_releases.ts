/**
 * packages/db/src/schema/workflow_releases.ts
 *
 * Signed-off promotions of git-authored workflow packages (Phase D3).
 *
 * The package's manifest.stage (in git, release-gated in CI) says what a
 * workflow is READY for. A row here says a second person SIGNED IT OFF to go
 * live at that stage: the request rode the pending_actions two-person queue
 * (pending_action_id), and approval wrote this row with the passing test
 * report captured at proposal time.
 *
 * The live stage of a workflow is its newest non-revoked row. Revoking (a
 * demotion) sets revoked_at; rows are never deleted, so the history of who
 * signed what off stays complete.
 */

import { mysqlTable, bigint, varchar, json, datetime, index } from 'drizzle-orm/mysql-core';

/**
 * @TenantScoped platform
 * Portal-wide release ledger (single-tenant portal) — no tenant filter.
 */
export const workflowReleases = mysqlTable(
  'workflow_releases',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    workflowKey: varchar('workflow_key', { length: 100 }).notNull(),
    stage: varchar('stage', { length: 20 }).notNull(),
    version: varchar('version', { length: 20 }).notNull(),
    testReportJson: json('test_report_json').notNull(),
    reason: varchar('reason', { length: 500 }).notNull(),
    proposedByUserId: bigint('proposed_by_user_id', { mode: 'number', unsigned: true }).notNull(),
    approvedByUserId: bigint('approved_by_user_id', { mode: 'number', unsigned: true }).notNull(),
    pendingActionId: bigint('pending_action_id', { mode: 'number', unsigned: true }).notNull(),
    approvedAt: datetime('approved_at', { mode: 'date', fsp: 3 }).notNull(),
    revokedAt: datetime('revoked_at', { mode: 'date', fsp: 3 }),
    revokedByUserId: bigint('revoked_by_user_id', { mode: 'number', unsigned: true }),
    revokeReason: varchar('revoke_reason', { length: 500 }),
  },
  (t) => ({
    keyApprovedIdx: index('workflow_releases_key_approved_idx').on(t.workflowKey, t.approvedAt),
  })
);

export type WorkflowRelease = typeof workflowReleases.$inferSelect;
export type NewWorkflowRelease = typeof workflowReleases.$inferInsert;
