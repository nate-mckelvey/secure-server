/**
 * packages/db/src/schema/pending_actions.ts
 *
 * Two-person approval queue (per rebuild-plan-v5 §23.6). Drafted at P0-25;
 * lands in 0000_baseline.
 *
 * Tenant model: `[ADM]` admin-context. The proposer drafts a destructive or
 * cross-tenant action; an approver of equal-or-greater role must approve
 * before it executes. Lifecycle: pending → approved/rejected/cancelled →
 * executed (only after approval).
 *
 * `proposal_json` carries the action payload (action_type-specific shape).
 * `decision_reason` is the approver's free-form justification (or rejection
 * explanation), surfaced in the audit_log entry for the bypass.
 */

import {
  mysqlTable,
  bigint,
  varchar,
  mysqlEnum,
  json,
  text,
  datetime,
  index,
} from 'drizzle-orm/mysql-core';

import { users } from './users';

export const pendingActionStatus = [
  'pending',
  'approved',
  'rejected',
  'cancelled',
  'executed',
] as const;
export type PendingActionStatus = (typeof pendingActionStatus)[number];

/**
 * @TenantScoped admin-context
 */
export const pendingActions = mysqlTable(
  'pending_actions',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    actionType: varchar('action_type', { length: 100 }).notNull(),

    proposerUserId: bigint('proposer_user_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),

    approverUserId: bigint('approver_user_id', { mode: 'number', unsigned: true }).references(
      () => users.id,
      { onDelete: 'restrict' }
    ),

    status: mysqlEnum('status', pendingActionStatus).notNull().default('pending'),

    proposalJson: json('proposal_json').notNull(),

    decisionReason: text('decision_reason'),

    proposedAt: datetime('proposed_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
    decidedAt: datetime('decided_at', { mode: 'date', fsp: 3 }),
    executedAt: datetime('executed_at', { mode: 'date', fsp: 3 }),
  },
  (t) => ({
    statusProposedIdx: index('pending_actions_status_proposed_idx').on(t.status, t.proposedAt),
    proposerIdx: index('pending_actions_proposer_idx').on(t.proposerUserId),
    approverIdx: index('pending_actions_approver_idx').on(t.approverUserId),
  })
);

export type PendingAction = typeof pendingActions.$inferSelect;
export type NewPendingAction = typeof pendingActions.$inferInsert;
