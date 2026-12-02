/**
 * apps/web/app/admin/workflow-feedback/actions.ts
 *
 * Phase D4 — submit feedback from a workflow page, and triage it in the
 * review queue. Rules live in lib/workflows/feedback.ts.
 *
 * Audit log:
 *   - workflow.feedback.submitted (payload {feedbackId, workflowKey, rating, isSuggestion})
 *   - workflow.feedback.triaged   (payload {feedbackId, workflowKey, outcome})
 */

'use server';

import { revalidatePath } from 'next/cache';
import { notFound } from 'next/navigation';

import { getWorkflowFeedback, insertWorkflowFeedback, triageWorkflowFeedback } from '@client/db';

import { isWorkflowSurface } from '@/lib/access-model';
import { auditLog } from '@/lib/audit-log';
import { requireSignedInUser, requireWorkflowAccess } from '@/lib/auth-helpers';
import {
  canTriageFeedback,
  feedbackKeyForSurface,
  feedbackKeysVisibleTo,
  feedbackWorkflows,
  parseFeedbackInput,
  parseTriageOutcome,
} from '@/lib/workflows/feedback';
import type { WorkflowHref } from '@/lib/access-model';

const QUEUE_PATH = '/admin/workflow-feedback';

export type FeedbackActionResult = { ok: true } | { ok: false; message: string };

export async function submitWorkflowFeedbackAction(
  _prev: FeedbackActionResult | null,
  formData: FormData
): Promise<FeedbackActionResult> {
  const surface = String(formData.get('surface') ?? '');
  if (!isWorkflowSurface(surface)) return { ok: false, message: 'Unknown workflow.' };
  const user = await requireWorkflowAccess(surface as WorkflowHref);

  const parsed = parseFeedbackInput({
    rating: formData.get('rating'),
    isSuggestion: formData.get('isSuggestion'),
    comment: formData.get('comment'),
    runRef: formData.get('runRef'),
  });
  if (!parsed.ok) return parsed;

  const workflowKey = feedbackKeyForSurface(surface);
  const version = feedbackWorkflows().find((w) => w.key === workflowKey)?.version ?? null;
  const pagePath = String(formData.get('pagePath') ?? surface).slice(0, 255);
  const feedbackId = await insertWorkflowFeedback({
    workflowKey,
    workflowVersion: version,
    runRef: parsed.value.runRef,
    rating: parsed.value.rating,
    isSuggestion: parsed.value.isSuggestion,
    comment: parsed.value.comment,
    userId: user.id,
    userRole: user.role,
    userDepartment: user.departmentKey,
    pagePath: pagePath.startsWith('/admin/') ? pagePath : surface,
    now: new Date(),
  });

  await auditLog({
    actionType: 'workflow.feedback.submitted',
    actorUserId: user.id,
    targetType: 'workflow_feedback',
    targetId: feedbackId,
    payload: {
      feedbackId,
      workflowKey,
      rating: parsed.value.rating,
      isSuggestion: parsed.value.isSuggestion,
    },
  });
  revalidatePath(QUEUE_PATH);
  return { ok: true };
}

export async function triageWorkflowFeedbackAction(formData: FormData): Promise<void> {
  const user = await requireSignedInUser(QUEUE_PATH);
  if (feedbackKeysVisibleTo(user).length === 0) notFound();

  const id = Number(formData.get('feedbackId'));
  const outcome = parseTriageOutcome(formData.get('outcome'));
  if (!Number.isInteger(id) || id <= 0 || !outcome) return;
  const note =
    String(formData.get('note') ?? '')
      .trim()
      .slice(0, 1000) || null;

  const row = await getWorkflowFeedback(id);
  if (!row || row.status !== 'new' || !canTriageFeedback(user, row.workflowKey)) return;

  await triageWorkflowFeedback({ id, outcome, note, triagedByUserId: user.id, now: new Date() });
  await auditLog({
    actionType: 'workflow.feedback.triaged',
    actorUserId: user.id,
    targetType: 'workflow_feedback',
    targetId: id,
    payload: { feedbackId: id, workflowKey: row.workflowKey, outcome },
    auditReason: `${user.email} triaged feedback #${id} on ${row.workflowKey} as ${outcome}`,
  });
  revalidatePath(QUEUE_PATH);
}
