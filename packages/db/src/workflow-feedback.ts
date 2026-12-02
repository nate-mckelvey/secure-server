/**
 * packages/db/src/workflow-feedback.ts
 *
 * Read / write helpers for workflow_feedback (Phase D4). Callers own
 * validation, authorization and auditing.
 */

import { and, desc, eq, inArray, sql } from 'drizzle-orm';

import { db, workflowFeedback, type WorkflowFeedback } from './index';

export async function insertWorkflowFeedback(row: {
  workflowKey: string;
  workflowVersion: string | null;
  runRef: string | null;
  rating: 'up' | 'down' | null;
  isSuggestion: boolean;
  comment: string | null;
  userId: number;
  userRole: string;
  userDepartment: string | null;
  pagePath: string | null;
  now: Date;
}): Promise<number> {
  const result = (await db.insert(workflowFeedback).values({
    workflowKey: row.workflowKey,
    workflowVersion: row.workflowVersion,
    runRef: row.runRef,
    rating: row.rating,
    isSuggestion: row.isSuggestion,
    comment: row.comment,
    userId: row.userId,
    userRole: row.userRole,
    userDepartment: row.userDepartment,
    pagePath: row.pagePath,
    status: 'new',
    createdAt: row.now,
  })) as unknown as [{ insertId?: number }, unknown];
  const id = Number(result[0]?.insertId ?? 0);
  if (!id) throw new Error('workflow_feedback insert returned no id');
  return id;
}

/** Newest first, limited to the given workflows (the viewer's scope). */
export async function listWorkflowFeedback(opts: {
  workflowKeys: readonly string[];
  status?: 'new' | 'triaged';
  limit: number;
}): Promise<WorkflowFeedback[]> {
  if (opts.workflowKeys.length === 0) return [];
  const where = opts.status
    ? and(
        inArray(workflowFeedback.workflowKey, [...opts.workflowKeys]),
        eq(workflowFeedback.status, opts.status)
      )
    : inArray(workflowFeedback.workflowKey, [...opts.workflowKeys]);
  return db
    .select()
    .from(workflowFeedback)
    .where(where)
    .orderBy(desc(workflowFeedback.createdAt), desc(workflowFeedback.id))
    .limit(opts.limit);
}

export interface WorkflowFeedbackSummary {
  workflowKey: string;
  up: number;
  down: number;
  suggestions: number;
  untriaged: number;
}

/** Per-workflow counts — patterns matter more than any single comment. */
export async function summarizeWorkflowFeedback(
  workflowKeys: readonly string[]
): Promise<WorkflowFeedbackSummary[]> {
  if (workflowKeys.length === 0) return [];
  const rows = await db
    .select({
      workflowKey: workflowFeedback.workflowKey,
      up: sql<number>`SUM(${workflowFeedback.rating} = 'up')`,
      down: sql<number>`SUM(${workflowFeedback.rating} = 'down')`,
      suggestions: sql<number>`SUM(${workflowFeedback.isSuggestion})`,
      untriaged: sql<number>`SUM(${workflowFeedback.status} = 'new')`,
    })
    .from(workflowFeedback)
    .where(inArray(workflowFeedback.workflowKey, [...workflowKeys]))
    .groupBy(workflowFeedback.workflowKey);
  return rows.map((r) => ({
    workflowKey: r.workflowKey,
    up: Number(r.up ?? 0),
    down: Number(r.down ?? 0),
    suggestions: Number(r.suggestions ?? 0),
    untriaged: Number(r.untriaged ?? 0),
  }));
}

export async function getWorkflowFeedback(id: number): Promise<WorkflowFeedback | null> {
  const rows = await db.select().from(workflowFeedback).where(eq(workflowFeedback.id, id)).limit(1);
  return rows[0] ?? null;
}

export async function triageWorkflowFeedback(opts: {
  id: number;
  outcome: string;
  note: string | null;
  triagedByUserId: number;
  now: Date;
}): Promise<void> {
  await db
    .update(workflowFeedback)
    .set({
      status: 'triaged',
      triageOutcome: opts.outcome,
      triageNote: opts.note,
      triagedByUserId: opts.triagedByUserId,
      triagedAt: opts.now,
    })
    .where(eq(workflowFeedback.id, opts.id));
}
