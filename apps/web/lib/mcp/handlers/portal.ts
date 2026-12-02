/**
 * apps/web/lib/mcp/handlers/portal.ts
 *
 * R5 (promise-audit Wave 3) — the identity-scoped portal tools:
 * get_my_usage, get_my_requests, propose_revision.
 *
 * Identity model (documented in manifest.ts): the chat loop prepends
 * `[portal-context] chat_capability=<token>` to every message it forwards
 * to the orchestrator. The token is a short-lived HMAC capability for that
 * turn's chat session and its signed-in owner (lib/mcp/turn-capability.ts),
 * so the agent cannot name another user's session. These tools require it,
 * and re-check that the session is still owned by that user. All data
 * access is scoped to that user:
 *   - get_my_usage      → R1's loadUserUsage (ownership join).
 *   - get_my_requests   → pending_actions WHERE proposer = the user
 *                         (admin-context table ⇒ adminScopedQuery with an
 *                         mcp.* reason; the WHERE keeps it self-scoped).
 *   - propose_revision  → createPendingAction (HELD; nothing executes
 *                         unapproved — docs/approvals-held-state.md).
 *
 * A missing, forged, expired or no-longer-owned capability returns a
 * structured `status:"unresolved_session"` error payload — the tools never
 * fall back to cross-user data.
 */

import 'server-only';

import {
  db,
  chatSessions,
  pendingActions,
  createPendingAction,
  KNOWN_PENDING_ACTION_TYPES,
  desc,
  eq,
} from '@client/db';
import { adminScopedQuery, loadSpendCeilingsConfig, logger } from '@client/shared';

import { loadUserUsage } from '@/lib/usage/load-user-usage';

import { type ChatTurnIdentity, verifyChatTurnCapability } from '../turn-capability';
import { invalidParams, jsonToolResult, requireString, type ToolCallResult } from '../types';

export const REVISION_TARGET_MAX_CHARS = 200;
export const REVISION_SUMMARY_MAX_CHARS = 2000;
export const REVISION_CONTENT_MAX_CHARS = 16000;
export const REVISION_CONTEXT_MAX_CHARS = 2000;
export const MY_REQUESTS_LIMIT = 25;

// ---------------------------------------------------------------------------
// Session-owner resolution (the identity seam all four tools share)
// ---------------------------------------------------------------------------

/**
 * Resolve the signed-in user who owns a chat session. Returns null for an
 * unknown session id AND for ownerless (anonymous) sessions — both mean
 * "no user identity", and the caller returns a structured error.
 */
export async function resolveSessionOwnerUserId(chatSessionId: number): Promise<number | null> {
  const rows = await db
    .select({ ownerUserId: chatSessions.ownerUserId })
    .from(chatSessions)
    .where(eq(chatSessions.id, chatSessionId))
    .limit(1);
  const owner = rows[0]?.ownerUserId;
  return owner === null || owner === undefined ? null : Number(owner);
}

/**
 * The identity seam every identity-scoped tool shares: a genuine, unexpired
 * turn capability whose chat session is still owned by the user it names.
 */
export async function resolveTurnIdentity(capability: string): Promise<ChatTurnIdentity | null> {
  const identity = verifyChatTurnCapability(capability);
  if (!identity) return null;
  const owner = await resolveSessionOwnerUserId(identity.chatSessionId);
  return owner === identity.userId ? identity : null;
}

export function unresolvedTurn(): ToolCallResult {
  return jsonToolResult(
    {
      status: 'unresolved_session',
      error_detail:
        'chat_capability is missing, expired, or not valid for this chat. Use the ' +
        'chat_capability from the [portal-context] line of the CURRENT user message.',
    },
    true
  );
}

// ---------------------------------------------------------------------------
// get_my_usage
// ---------------------------------------------------------------------------

export async function handleGetMyUsage(args: Record<string, unknown>): Promise<ToolCallResult> {
  const capability = requireString(args.chat_capability);
  if (capability === null) {
    return invalidParams('get_my_usage.arguments.chat_capability is required');
  }
  const identity = await resolveTurnIdentity(capability);
  if (identity === null) return unresolvedTurn();
  const { userId } = identity;

  const usage = await loadUserUsage(userId);
  const budget = loadSpendCeilingsConfig().monthlyBudgetUsd;

  const totals = (t: {
    costUsd: number;
    invocations: number;
    inputTokens: number;
    outputTokens: number;
  }) => ({
    cost_usd: Number(t.costUsd.toFixed(8)),
    runs: t.invocations,
    input_tokens: t.inputTokens,
    output_tokens: t.outputTokens,
  });

  return jsonToolResult(
    {
      status: 'ok',
      current_month: { month: usage.currentMonthLabel, ...totals(usage.currentMonth) },
      prior_month: { month: usage.priorMonthLabel, ...totals(usage.priorMonth) },
      all_time: totals(usage.allTime),
      monthly_budget_usd: budget,
      note:
        'Figures come from the portal ledger (same source as the /usage receipts page); ' +
        'Metered rows carry provider-billing figures, Estimated rows a local heuristic.',
    },
    false
  );
}

// ---------------------------------------------------------------------------
// get_my_requests
// ---------------------------------------------------------------------------

export async function handleGetMyRequests(args: Record<string, unknown>): Promise<ToolCallResult> {
  const capability = requireString(args.chat_capability);
  if (capability === null) {
    return invalidParams('get_my_requests.arguments.chat_capability is required');
  }
  const identity = await resolveTurnIdentity(capability);
  if (identity === null) return unresolvedTurn();
  const { userId } = identity;

  // pending_actions is admin-context; this read is self-scoped by the
  // proposer filter and audited via the adminScopedQuery reason.
  const rows = await adminScopedQuery('mcp.get_my_requests', async () =>
    db
      .select({
        id: pendingActions.id,
        actionType: pendingActions.actionType,
        status: pendingActions.status,
        decisionReason: pendingActions.decisionReason,
        proposedAt: pendingActions.proposedAt,
        decidedAt: pendingActions.decidedAt,
      })
      .from(pendingActions)
      .where(eq(pendingActions.proposerUserId, userId))
      .orderBy(desc(pendingActions.proposedAt), desc(pendingActions.id))
      .limit(MY_REQUESTS_LIMIT)
  );

  return jsonToolResult(
    {
      status: 'ok',
      requests: rows.map((r) => ({
        id: Number(r.id),
        action_type: r.actionType,
        status: r.status,
        decision_reason: r.decisionReason,
        proposed_at: r.proposedAt?.toISOString() ?? null,
        decided_at: r.decidedAt?.toISOString() ?? null,
      })),
      note:
        rows.length === 0
          ? 'No requests on file for this user. propose_revision creates one.'
          : `Newest ${rows.length} request(s); pending rows await a human decision at /admin/approvals.`,
    },
    false
  );
}

// ---------------------------------------------------------------------------
// propose_revision
// ---------------------------------------------------------------------------

export async function handleProposeRevision(
  args: Record<string, unknown>
): Promise<ToolCallResult> {
  const capability = requireString(args.chat_capability);
  if (capability === null) {
    return invalidParams('propose_revision.arguments.chat_capability is required');
  }
  const target = requireString(args.target);
  if (!target) return invalidParams('propose_revision.arguments.target is required');
  if (target.length > REVISION_TARGET_MAX_CHARS) {
    return invalidParams(
      `propose_revision.arguments.target exceeds ${REVISION_TARGET_MAX_CHARS} chars`
    );
  }
  const summary = requireString(args.summary);
  if (!summary) return invalidParams('propose_revision.arguments.summary is required');
  if (summary.length > REVISION_SUMMARY_MAX_CHARS) {
    return invalidParams(
      `propose_revision.arguments.summary exceeds ${REVISION_SUMMARY_MAX_CHARS} chars`
    );
  }
  const proposedContent = requireString(args.proposed_content);
  if (!proposedContent)
    return invalidParams('propose_revision.arguments.proposed_content is required');
  if (proposedContent.length > REVISION_CONTENT_MAX_CHARS) {
    return invalidParams(
      `propose_revision.arguments.proposed_content exceeds ${REVISION_CONTENT_MAX_CHARS} chars`
    );
  }
  const context = typeof args.context === 'string' ? args.context.trim() : '';
  if (context.length > REVISION_CONTEXT_MAX_CHARS) {
    return invalidParams(
      `propose_revision.arguments.context exceeds ${REVISION_CONTEXT_MAX_CHARS} chars`
    );
  }

  const identity = await resolveTurnIdentity(capability);
  if (identity === null) return unresolvedTurn();
  const { chatSessionId, userId } = identity;

  // HELD, not executed — the two-person approval queue is the only path
  // forward for this proposal (docs/approvals-held-state.md).
  const result = await createPendingAction({
    actionType: KNOWN_PENDING_ACTION_TYPES.agent_propose_revision,
    proposerUserId: userId,
    proposalJson: {
      target,
      summary,
      proposedContent,
      context: context || null,
      chatSessionId,
      proposedVia: 'mcp.propose_revision',
    },
  });

  if (!result.ok) {
    logger.error('mcp.propose_revision.create_failed', {
      chatSessionId,
      userId,
      error: result.error,
    });
    return jsonToolResult(
      {
        status: 'error',
        error_detail:
          'The proposal could not be recorded. Nothing was executed. Tell the user to try again or contact their admin.',
      },
      true
    );
  }

  logger.info('mcp.propose_revision.held', {
    pendingActionId: result.pendingActionId,
    chatSessionId,
    userId,
  });

  return jsonToolResult(
    {
      status: 'held',
      pending_action_id: result.pendingActionId,
      note_for_user:
        'The revision was submitted to the approval queue. Nothing changes until a human admin ' +
        'approves it with a reason at /admin/approvals. Check its status any time with get_my_requests.',
    },
    false
  );
}
