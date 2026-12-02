/**
 * packages/db/src/schema/workflow_feedback.ts
 *
 * Phase D4 — the feedback box on every workflow result, and its single
 * review queue (v4 "Feedback and Improvement Loop").
 *
 * A submission is a thumbs up / down and/or a comment, optionally flagged
 * "suggest an improvement" (allowed on good results too). Its context is
 * captured automatically — who, their role and department, which workflow
 * and version, which run, which page — so nobody has to explain the
 * situation to file useful feedback.
 *
 * NOTHING here changes a workflow. The initiative owner (or a founder /
 * admin) triages each submission to an outcome — a rule change, a memory
 * entry, an SOP revision, a new test case, a code fix, or nothing — and the
 * change itself goes through git like everything else.
 */

import {
  mysqlTable,
  bigint,
  varchar,
  boolean,
  text,
  datetime,
  index,
} from 'drizzle-orm/mysql-core';

/**
 * @TenantScoped platform
 * Portal-wide review queue (single-tenant portal). Reads are gated in the
 * app by role / initiative ownership (apps/web/lib/workflows/feedback.ts).
 */
export const workflowFeedback = mysqlTable(
  'workflow_feedback',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),
    workflowKey: varchar('workflow_key', { length: 100 }).notNull(),
    workflowVersion: varchar('workflow_version', { length: 20 }),
    runRef: varchar('run_ref', { length: 100 }),
    rating: varchar('rating', { length: 4 }),
    isSuggestion: boolean('is_suggestion').notNull().default(false),
    comment: text('comment'),
    userId: bigint('user_id', { mode: 'number', unsigned: true }).notNull(),
    userRole: varchar('user_role', { length: 30 }).notNull(),
    userDepartment: varchar('user_department', { length: 64 }),
    pagePath: varchar('page_path', { length: 255 }),
    status: varchar('status', { length: 10 }).notNull().default('new'),
    triageOutcome: varchar('triage_outcome', { length: 20 }),
    triageNote: varchar('triage_note', { length: 1000 }),
    triagedByUserId: bigint('triaged_by_user_id', { mode: 'number', unsigned: true }),
    triagedAt: datetime('triaged_at', { mode: 'date', fsp: 3 }),
    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
  },
  (t) => ({
    workflowStatusIdx: index('workflow_feedback_workflow_status_idx').on(
      t.workflowKey,
      t.status,
      t.createdAt
    ),
  })
);

export type WorkflowFeedback = typeof workflowFeedback.$inferSelect;
export type NewWorkflowFeedback = typeof workflowFeedback.$inferInsert;
