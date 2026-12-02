/**
 * apps/web/app/admin/approvals/actions.ts
 *
 * R3 — server actions for the two-person approval queue: approve / reject
 * a pending action WITH a required free-form reason. Follows the S77
 * admin-mutation canon (requireFounder gate, input coercion, typed error
 * results, audit row + logger per transition).
 *
 * Defense in depth, three layers:
 *   1. Application guards here (row exists, still pending, approver is not
 *      the proposer, reason non-empty).
 *   2. The guarded UPDATE's WHERE re-asserts status='pending' AND
 *      proposer != approver (concurrent-decision safe: second decider
 *      matches 0 rows and gets a friendly "already decided").
 *   3. The 0003 DB CHECK constraints reject any write that slips past
 *      both (self-approval, decided-without-reason, approval-without-
 *      approver) — surfaced as a typed CheckViolationError, never a 500.
 *
 * Audit shape (prefixes pre-registered in audit-log-redaction-rules):
 *   - admin.pending_action_approve  target_id=<pendingActionId>
 *   - admin.pending_action_reject   target_id=<pendingActionId>
 *   payload: {pendingActionId, actionType, proposerUserId, reasonLength}
 *   (the REASON ITSELF goes in decision_reason + audit_reason, not the
 *   payload — payload stays PII-light per S88.)
 *
 * Who decides: founders decide every row. Admins (IT) and a workflow's
 * process owner may also decide 'workflow.promote' rows they are an
 * approver for (lib/workflows/promotion.ts mayDecideAction) — and approving
 * one EXECUTES it immediately: the sign-off IS the action, so the
 * workflow_releases row is written and the action marked executed.
 *
 * NOTE on 'executed': R3 ships NO executor. Approval parks the row at
 * 'approved' — the action's owner (today: a human following the proposal)
 * carries it out and may mark it executed in a future slice. Nothing in
 * the chassis auto-executes approved rows; that is the honest current
 * state of the held-state doctrine, documented in
 * docs/approvals-held-state.md.
 */

'use server';

import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

import { notFound } from 'next/navigation';

import { requireSignedInUser } from '@/lib/auth-helpers';
import { canSeeApprovals } from '@/lib/access-model';
import {
  WORKFLOW_PROMOTE_ACTION,
  mayDecideAction,
  parsePromotionProposal,
} from '@/lib/workflows/promotion';
import { auditLog } from '@/lib/audit-log';
import { logger, adminScopedQuery } from '@client/shared';
import { db, pendingActions, eq, and, ne, insertWorkflowRelease } from '@client/db';

import { coerceDecisionInput, isCheckViolation } from './_lib/decision-input';

const REVALIDATE_LIST = '/admin/approvals';

interface ApprovalActionResult {
  ok: boolean;
  kind?: 'approved' | 'rejected';
  pendingActionId?: number;
  error?: string;
}

// ---------------------------------------------------------------------------
// Shared transition core
// ---------------------------------------------------------------------------

async function decidePendingAction(
  decision: 'approved' | 'rejected',
  formData: FormData
): Promise<ApprovalActionResult> {
  const actionTypeLabel =
    decision === 'approved' ? 'admin.pending_action_approve' : 'admin.pending_action_reject';
  try {
    const approver = await requireSignedInUser('/admin/approvals');
    if (!canSeeApprovals(approver)) notFound();

    const coerced = coerceDecisionInput(formData.get('pendingActionId'), formData.get('reason'));
    if ('error' in coerced) return { ok: false, error: coerced.error };
    const { pendingActionId, reason } = coerced;

    // Load first: friendly classification for not-found / already-decided /
    // self-approval before the guarded UPDATE runs.
    const rows = await adminScopedQuery(`${actionTypeLabel}.load_row`, async () =>
      db.select().from(pendingActions).where(eq(pendingActions.id, pendingActionId)).limit(1)
    );
    const row = rows[0];
    if (!row) return { ok: false, error: `Pending action ${pendingActionId} not found.` };
    if (row.status !== 'pending') {
      return { ok: false, error: `Action ${pendingActionId} was already ${row.status}.` };
    }
    if (!mayDecideAction(approver, row)) {
      return { ok: false, error: 'You are not an approver for this request.' };
    }
    if (Number(row.proposerUserId) === approver.id) {
      return {
        ok: false,
        error: 'You proposed this action — a different admin must decide it (two-person rule).',
      };
    }

    // Guarded transition: WHERE re-asserts pending + not-self so a
    // concurrent decision or a stale form can't double-apply.
    const now = new Date();
    await adminScopedQuery(`${actionTypeLabel}.transition`, async () =>
      db
        .update(pendingActions)
        .set({
          status: decision,
          approverUserId: approver.id,
          decisionReason: reason,
          decidedAt: now,
        })
        .where(
          and(
            eq(pendingActions.id, pendingActionId),
            eq(pendingActions.status, 'pending'),
            ne(pendingActions.proposerUserId, approver.id)
          )
        )
    );

    // Re-read to confirm the transition landed (matched-rows semantics are
    // ambiguous under CLIENT_FOUND_ROWS — S262; the row state is the truth).
    const after = await adminScopedQuery(`${actionTypeLabel}.confirm`, async () =>
      db
        .select({ status: pendingActions.status, approverUserId: pendingActions.approverUserId })
        .from(pendingActions)
        .where(eq(pendingActions.id, pendingActionId))
        .limit(1)
    );
    if (after[0]?.status !== decision || Number(after[0]?.approverUserId) !== approver.id) {
      return {
        ok: false,
        error: `Action ${pendingActionId} was decided concurrently — refresh to see its current state.`,
      };
    }

    await auditLog({
      actionType: actionTypeLabel,
      actorUserId: approver.id,
      targetType: 'pending_action',
      targetId: pendingActionId,
      payload: {
        pendingActionId,
        actionType: row.actionType,
        proposerUserId: Number(row.proposerUserId),
        reasonLength: reason.length,
      },
      auditReason: `Approver (${approver.email}) ${decision} pending_action ${pendingActionId} (${row.actionType}): ${reason.slice(0, 300)}`,
    });

    logger.info(`${actionTypeLabel}.ok`, {
      pendingActionId,
      actionType: row.actionType,
      actorUserId: approver.id,
      proposerUserId: Number(row.proposerUserId),
    });

    if (decision === 'approved' && row.actionType === WORKFLOW_PROMOTE_ACTION) {
      await executeWorkflowPromotion({
        pendingActionId,
        proposalJson: row.proposalJson,
        proposerUserId: Number(row.proposerUserId),
        approver: approver,
        now,
      });
    }

    revalidatePath(REVALIDATE_LIST);
    return { ok: true, kind: decision, pendingActionId };
  } catch (err) {
    if (isCheckViolation(err)) {
      // The DB-level lifecycle constraint fired — the last line of defense.
      Sentry.captureException(err, { tags: { area: actionTypeLabel, layer: 'db_check' } });
      return {
        ok: false,
        error:
          'The database rejected this transition (lifecycle constraint). ' +
          'This usually means a concurrent change — refresh and retry.',
      };
    }
    Sentry.captureException(err, { tags: { area: actionTypeLabel } });
    return { ok: false, error: err instanceof Error ? err.message : 'unknown error' };
  }
}

/**
 * D3 — an approved promotion goes live at once: write the workflow_releases
 * row (the DB re-checks approver != proposer) and mark the action executed.
 */
async function executeWorkflowPromotion(opts: {
  pendingActionId: number;
  proposalJson: unknown;
  proposerUserId: number;
  approver: { id: number; email: string };
  now: Date;
}): Promise<void> {
  const proposal = parsePromotionProposal(opts.proposalJson);
  if (!proposal) throw new Error(`pending action ${opts.pendingActionId} has no valid promotion`);
  const releaseId = await adminScopedQuery('workflow.promote.insert_release', async () =>
    insertWorkflowRelease({
      workflowKey: proposal.workflowKey,
      stage: proposal.toStage,
      version: proposal.version,
      testReport: proposal.testReport,
      reason: proposal.reason,
      proposedByUserId: opts.proposerUserId,
      approvedByUserId: opts.approver.id,
      pendingActionId: opts.pendingActionId,
      approvedAt: opts.now,
    })
  );
  await adminScopedQuery('workflow.promote.mark_executed', async () =>
    db
      .update(pendingActions)
      .set({ status: 'executed', executedAt: opts.now })
      .where(
        and(eq(pendingActions.id, opts.pendingActionId), eq(pendingActions.status, 'approved'))
      )
  );
  await auditLog({
    actionType: 'workflow.promoted',
    actorUserId: opts.approver.id,
    targetType: 'workflow_releases',
    targetId: releaseId,
    payload: {
      workflowKey: proposal.workflowKey,
      stage: proposal.toStage,
      version: proposal.version,
      pendingActionId: opts.pendingActionId,
      proposerUserId: opts.proposerUserId,
    },
    auditReason: `${opts.approver.email} signed off ${proposal.workflowKey} v${proposal.version} to go live at ${proposal.toStage}`,
  });
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Form-action wrappers return the result object (usable with
 * useActionState later; today the queue page binds them to plain <form
 * action> and the revalidated queue is the visible result surface).
 */
export async function approvePendingActionAction(formData: FormData): Promise<void> {
  await decidePendingAction('approved', formData);
}

export async function rejectPendingActionAction(formData: FormData): Promise<void> {
  await decidePendingAction('rejected', formData);
}

/** Test seam — the shared transition core (async, so exportable here). */
export async function __decidePendingActionForTests(
  decision: 'approved' | 'rejected',
  formData: FormData
): Promise<ApprovalActionResult> {
  return decidePendingAction(decision, formData);
}
