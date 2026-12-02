/**
 * packages/db/src/pending-actions.ts
 *
 * R3 (promise-audit Wave 3) — the writeable helper API for creating HELD
 * actions in the two-person approval queue. This is the ONLY sanctioned
 * write path for proposing: producers (e.g. the proposeRevision MCP tool)
 * call `createPendingAction` and STOP — nothing executes until a different
 * human approves the row at /admin/approvals.
 *
 * Held-state doctrine (docs/approvals-held-state.md):
 *   propose (INSERT pending) → human review (approve/reject WITH reason)
 *   → only then may an executor act (status 'executed'). The DB itself
 *   enforces the lifecycle via the 0003 CHECK constraints:
 *     - approver may never equal proposer,
 *     - decided rows must carry a non-empty decision_reason,
 *     - approved/rejected/executed rows must record an approver.
 *
 * Only the INSERT lives here (INSERTs are exempt from the tenant-scope
 * rule; they add a row rather than read across tenants). The queue's
 * SELECT/UPDATE surfaces live in apps/web (admin loaders + server actions
 * wrapped in adminScopedQuery) — same split as every other admin-context
 * table.
 */

import { db } from './index';
import { pendingActions } from './schema/pending_actions';

/** MySQL ER_CHECK_CONSTRAINT_VIOLATED — the 0003 lifecycle constraints. */
export const PENDING_ACTION_CHECK_VIOLATED_ERRNO = 3819;

/**
 * Action types with a registered producer. Not an enum in the DB (the
 * column is a free varchar(100)) — this list documents what exists so the
 * queue UI can label rows; unknown types still render generically.
 */
export const KNOWN_PENDING_ACTION_TYPES = {
  /** R5 — agent-proposed content/config revision (proposal_json carries target + diff). */
  agent_propose_revision: 'agent.propose_revision',
  /**
   * D3 — sign-off for a workflow package to go live at a stage
   * (proposal_json: {workflowKey, toStage, version, reason, testReport}).
   * Decidable by founders, admins, and the workflow's process owner;
   * approval executes immediately (writes workflow_releases).
   */
  workflow_promote: 'workflow.promote',
} as const;

export interface CreatePendingActionInput {
  /** e.g. KNOWN_PENDING_ACTION_TYPES.agent_propose_revision. Max 100 chars. */
  actionType: string;
  /** The user on whose behalf the action is proposed (MCP auth context user). */
  proposerUserId: number;
  /** Action-type-specific payload; stored verbatim in proposal_json. */
  proposalJson: Record<string, unknown>;
}

export type CreatePendingActionResult =
  | { ok: true; pendingActionId: number }
  | { ok: false; error: string };

/**
 * Insert one held action in status 'pending'. Never throws — a failed
 * insert returns {ok:false} so producers (agent tools) degrade gracefully.
 * Returns the new row id via insertId (CLIENT_FOUND_ROWS-safe — S262).
 */
export async function createPendingAction(
  input: CreatePendingActionInput
): Promise<CreatePendingActionResult> {
  try {
    if (!input.actionType || input.actionType.trim().length === 0) {
      return { ok: false, error: 'actionType must be non-empty' };
    }
    if (input.actionType.length > 100) {
      return { ok: false, error: 'actionType exceeds 100 chars' };
    }
    if (!Number.isInteger(input.proposerUserId) || input.proposerUserId <= 0) {
      return { ok: false, error: 'proposerUserId must be a positive integer' };
    }
    const result = (await db.insert(pendingActions).values({
      actionType: input.actionType.trim(),
      proposerUserId: input.proposerUserId,
      status: 'pending',
      proposalJson: input.proposalJson,
      proposedAt: new Date(),
    })) as unknown as [{ insertId?: number }, unknown];
    const id = result[0]?.insertId;
    if (!id) return { ok: false, error: 'insert returned no id' };
    return { ok: true, pendingActionId: Number(id) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
