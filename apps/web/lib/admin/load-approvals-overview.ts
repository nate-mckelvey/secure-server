/**
 * apps/web/lib/admin/load-approvals-overview.ts
 *
 * R3 — server-side loader for the /admin/approvals queue. Two row sets:
 * the open queue (status='pending', oldest first — FIFO review order) and
 * the recent decision history (everything else, newest decision first).
 *
 * pending_actions is admin-context scoped — every read here is wrapped in
 * adminScopedQuery per the require-tenant-scope contract. Proposer /
 * approver identities are hydrated from `users` for display.
 */

import {
  db,
  pendingActions,
  users,
  desc,
  asc,
  eq,
  inArray,
  ne,
  type PendingAction,
} from '@client/db';
import { adminScopedQuery } from '@client/shared';

export const APPROVALS_PENDING_LIMIT = 200;
export const APPROVALS_DECIDED_LIMIT = 50;

export interface ApprovalRow {
  action: PendingAction;
  proposerLabel: string;
  approverLabel: string | null;
  /** proposal_json rendered for display (pretty-printed, clamped). */
  proposalPreview: string;
}

export interface ApprovalsOverview {
  pending: ApprovalRow[];
  decided: ApprovalRow[];
}

/**
 * Pretty-print a proposal payload for the queue table. Clamped so a
 * pathological payload can't blow up the page; the full JSON stays in the
 * DB row (and the audit trail on decision).
 */
export function renderProposalPreview(proposalJson: unknown, maxChars = 2000): string {
  let text: string;
  try {
    text = JSON.stringify(proposalJson, null, 2) ?? 'null';
  } catch {
    text = String(proposalJson);
  }
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n… (${text.length - maxChars} more chars — full payload in the DB row)`;
}

async function hydrateUserLabels(rows: PendingAction[]): Promise<Map<number, string>> {
  const ids = new Set<number>();
  for (const r of rows) {
    ids.add(Number(r.proposerUserId));
    if (r.approverUserId !== null && r.approverUserId !== undefined) {
      ids.add(Number(r.approverUserId));
    }
  }
  if (ids.size === 0) return new Map();
  const userRows = await adminScopedQuery('admin.approvals.hydrate_users', async () =>
    db
      .select({ id: users.id, email: users.email, name: users.name })
      .from(users)
      .where(inArray(users.id, Array.from(ids)))
  );
  const map = new Map<number, string>();
  for (const u of userRows) map.set(Number(u.id), u.email ?? u.name ?? `user#${u.id}`);
  return map;
}

function toApprovalRow(action: PendingAction, labels: Map<number, string>): ApprovalRow {
  const proposerId = Number(action.proposerUserId);
  const approverId =
    action.approverUserId === null || action.approverUserId === undefined
      ? null
      : Number(action.approverUserId);
  return {
    action,
    proposerLabel: labels.get(proposerId) ?? `user#${proposerId}`,
    approverLabel: approverId === null ? null : (labels.get(approverId) ?? `user#${approverId}`),
    proposalPreview: renderProposalPreview(action.proposalJson),
  };
}

export async function loadApprovalsOverview(): Promise<ApprovalsOverview> {
  const [pendingRows, decidedRows] = await Promise.all([
    adminScopedQuery('admin.approvals.list_pending', async () =>
      db
        .select()
        .from(pendingActions)
        .where(eq(pendingActions.status, 'pending'))
        .orderBy(asc(pendingActions.proposedAt), asc(pendingActions.id))
        .limit(APPROVALS_PENDING_LIMIT)
    ),
    adminScopedQuery('admin.approvals.list_decided', async () =>
      db
        .select()
        .from(pendingActions)
        .where(ne(pendingActions.status, 'pending'))
        .orderBy(desc(pendingActions.decidedAt), desc(pendingActions.id))
        .limit(APPROVALS_DECIDED_LIMIT)
    ),
  ]);

  const labels = await hydrateUserLabels([...pendingRows, ...decidedRows]);

  return {
    pending: pendingRows.map((r) => toApprovalRow(r, labels)),
    decided: decidedRows.map((r) => toApprovalRow(r, labels)),
  };
}
