/**
 * packages/db/src/workflow-releases.ts
 *
 * Read / write helpers for workflow_releases (Phase D3). Callers own the
 * authorization (who may approve / demote) and auditing.
 */

import { and, desc, eq, isNull } from 'drizzle-orm';

import { db, workflowReleases, type WorkflowRelease } from './index';

export async function insertWorkflowRelease(row: {
  workflowKey: string;
  stage: string;
  version: string;
  testReport: unknown;
  reason: string;
  proposedByUserId: number;
  approvedByUserId: number;
  pendingActionId: number;
  approvedAt: Date;
}): Promise<number> {
  const result = (await db.insert(workflowReleases).values({
    workflowKey: row.workflowKey,
    stage: row.stage,
    version: row.version,
    testReportJson: row.testReport,
    reason: row.reason,
    proposedByUserId: row.proposedByUserId,
    approvedByUserId: row.approvedByUserId,
    pendingActionId: row.pendingActionId,
    approvedAt: row.approvedAt,
  })) as unknown as [{ insertId?: number }, unknown];
  const id = Number(result[0]?.insertId ?? 0);
  if (!id) throw new Error('workflow_releases insert returned no id');
  return id;
}

/** Every non-revoked release, newest first. */
export async function listActiveWorkflowReleases(): Promise<WorkflowRelease[]> {
  return db
    .select()
    .from(workflowReleases)
    .where(isNull(workflowReleases.revokedAt))
    .orderBy(desc(workflowReleases.approvedAt), desc(workflowReleases.id));
}

/** workflow key → its live stage (the newest non-revoked release). */
export async function loadLiveWorkflowStages(): Promise<Record<string, string>> {
  const live: Record<string, string> = {};
  for (const r of await listActiveWorkflowReleases()) {
    if (!(r.workflowKey in live)) live[r.workflowKey] = r.stage;
  }
  return live;
}

/**
 * Demote: revoke the newest non-revoked release of a workflow. Returns the
 * revoked row, or null when the workflow has no live release.
 */
export async function revokeLatestWorkflowRelease(opts: {
  workflowKey: string;
  revokedByUserId: number;
  reason: string;
  now: Date;
}): Promise<WorkflowRelease | null> {
  const rows = await db
    .select()
    .from(workflowReleases)
    .where(
      and(eq(workflowReleases.workflowKey, opts.workflowKey), isNull(workflowReleases.revokedAt))
    )
    .orderBy(desc(workflowReleases.approvedAt), desc(workflowReleases.id))
    .limit(1);
  const latest = rows[0];
  if (!latest) return null;
  await db
    .update(workflowReleases)
    .set({ revokedAt: opts.now, revokedByUserId: opts.revokedByUserId, revokeReason: opts.reason })
    .where(and(eq(workflowReleases.id, latest.id), isNull(workflowReleases.revokedAt)));
  return latest;
}
