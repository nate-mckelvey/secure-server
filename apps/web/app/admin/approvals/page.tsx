/**
 * apps/web/app/admin/approvals/page.tsx
 *
 * R3 — the two-person approval queue ("Human-approved" made real). Lists
 * held actions (status='pending', FIFO) with approve/reject forms that
 * REQUIRE a free-form reason, plus the recent decision history. Nothing in
 * the chassis executes unapproved — see docs/approvals-held-state.md.
 *
 * Auth: founders see the whole queue; admins and workflow process owners see
 * only the workflow promotions they may decide (lib/workflows/promotion.ts).
 * The two-person rule is enforced in
 * the action layer AND by the 0003 DB CHECK constraints; the UI additionally
 * disables the buttons on rows the signed-in founder proposed.
 */

import { notFound } from 'next/navigation';

import { canSeeApprovals } from '@/lib/access-model';
import { requireSignedInUser } from '@/lib/auth-helpers';
import { mayDecideAction } from '@/lib/workflows/promotion';
import { loadApprovalsOverview, type ApprovalRow } from '@/lib/admin/load-approvals-overview';

import { approvePendingActionAction, rejectPendingActionAction } from './actions';
import { formatDateTimeMinutes } from '@/lib/format/date';

export const dynamic = 'force-dynamic';

function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    pending: 'bg-amber-50 text-amber-700',
    approved: 'bg-green-50 text-green-700',
    rejected: 'bg-red-50 text-red-700',
    cancelled: 'bg-gray-100 text-gray-600',
    executed: 'bg-blue-50 text-blue-700',
  };
  return (
    <span
      className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${styles[status] ?? 'bg-gray-100 text-gray-600'}`}
    >
      {status}
    </span>
  );
}

function PendingCard({ row, viewerUserId }: { row: ApprovalRow; viewerUserId: number }) {
  const isOwnProposal = Number(row.action.proposerUserId) === viewerUserId;
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-medium text-gray-900">#{row.action.id}</span>
            <span className="font-mono text-sm text-gray-700">{row.action.actionType}</span>
            <StatusBadge status={row.action.status} />
          </div>
          <div className="mt-1 text-xs text-gray-500">
            proposed by <span className="font-medium">{row.proposerLabel}</span> at{' '}
            {formatDateTimeMinutes(row.action.proposedAt)}
          </div>
        </div>
      </div>

      <pre className="mt-3 max-h-64 overflow-auto rounded-md bg-gray-50 p-3 text-xs text-gray-800">
        {row.proposalPreview}
      </pre>

      {isOwnProposal ? (
        <p className="mt-3 text-sm text-gray-500">
          You proposed this action — a different admin must decide it (two-person rule).
        </p>
      ) : (
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <form action={approvePendingActionAction} className="flex flex-col gap-2">
            <input type="hidden" name="pendingActionId" value={row.action.id} />
            <textarea
              name="reason"
              required
              rows={2}
              placeholder="Approval reason (required)"
              className="w-full rounded-md border border-gray-300 px-2 py-1 text-sm"
            />
            <button
              type="submit"
              className="rounded-md bg-green-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-green-700"
            >
              Approve
            </button>
          </form>
          <form action={rejectPendingActionAction} className="flex flex-col gap-2">
            <input type="hidden" name="pendingActionId" value={row.action.id} />
            <textarea
              name="reason"
              required
              rows={2}
              placeholder="Rejection reason (required)"
              className="w-full rounded-md border border-gray-300 px-2 py-1 text-sm"
            />
            <button
              type="submit"
              className="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700"
            >
              Reject
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

export default async function ApprovalsPage() {
  const viewer = await requireSignedInUser('/admin/approvals');
  if (!canSeeApprovals(viewer)) notFound();
  // Founders see the whole queue; admins and process owners see only the
  // workflow promotions they may decide.
  const all = await loadApprovalsOverview();
  const visible = (rows: typeof all.pending) =>
    rows.filter((r) => mayDecideAction(viewer, r.action));
  const overview = { pending: visible(all.pending), decided: visible(all.decided) };

  return (
    <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      <h1 className="text-2xl font-semibold text-gray-900">Approvals</h1>
      <p className="mt-1 text-sm text-gray-600">
        Held actions awaiting a human decision. Agents and automations may only <em>propose</em>;
        nothing executes unapproved, decisions require a reason, and no one can approve their own
        proposal (enforced in the app layer and by database constraints).
      </p>

      <h2 className="mt-8 text-lg font-medium text-gray-900">
        Pending ({overview.pending.length})
      </h2>
      {overview.pending.length === 0 ? (
        <div className="mt-3 rounded-lg border border-gray-200 bg-white px-5 py-10 text-center text-sm text-gray-500">
          The queue is empty — no actions are waiting for approval.
        </div>
      ) : (
        <div className="mt-3 space-y-4">
          {overview.pending.map((row) => (
            <PendingCard key={row.action.id} row={row} viewerUserId={viewer.id} />
          ))}
        </div>
      )}

      <h2 className="mt-10 text-lg font-medium text-gray-900">Recent decisions</h2>
      {overview.decided.length === 0 ? (
        <p className="mt-3 text-sm text-gray-500">No decisions yet.</p>
      ) : (
        <div className="mt-3 overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="min-w-full divide-y divide-gray-200 text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-gray-500">
                <th className="px-4 py-3 font-medium">ID</th>
                <th className="px-4 py-3 font-medium">Type</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Proposer</th>
                <th className="px-4 py-3 font-medium">Decider</th>
                <th className="px-4 py-3 font-medium">Reason</th>
                <th className="px-4 py-3 font-medium">Decided (UTC)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {overview.decided.map((row) => (
                <tr key={row.action.id}>
                  <td className="whitespace-nowrap px-4 py-2 text-gray-900">#{row.action.id}</td>
                  <td className="whitespace-nowrap px-4 py-2 font-mono text-xs text-gray-700">
                    {row.action.actionType}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2">
                    <StatusBadge status={row.action.status} />
                  </td>
                  <td className="whitespace-nowrap px-4 py-2 text-gray-600">{row.proposerLabel}</td>
                  <td className="whitespace-nowrap px-4 py-2 text-gray-600">
                    {row.approverLabel ?? '—'}
                  </td>
                  <td className="max-w-[20rem] truncate px-4 py-2 text-gray-600">
                    {row.action.decisionReason ?? '—'}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2 text-gray-600 tabular-nums">
                    {formatDateTimeMinutes(row.action.decidedAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
