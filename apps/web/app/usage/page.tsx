/**
 * apps/web/app/usage/page.tsx
 *
 * R1 (promise-audit Wave 2) — the customer-facing AI-usage receipts page.
 * "Every AI run, with a receipt": every signed-in user sees their own
 * agent-invocation ledger rows (per-run cost at full 8-decimal ledger
 * precision, model, tokens, honest Metered-vs-Estimated source labeling),
 * a current + prior month rollup, an all-time total, and a CSV export.
 *
 * Auth: middleware default-deny + requireSignedInUser (any role — this is
 * NOT an admin surface; tenant scoping happens in the query helper via the
 * chat_sessions ownership join).
 */

import { loadSpendCeilingsConfig } from '@client/shared';

import { requireSignedInUser } from '@/lib/auth-helpers';
import { isChatEnabledForRole } from '@/lib/chat/chat-access';
import {
  USAGE_PAGE_ROWS,
  formatTokens,
  formatUsd,
  loadUserUsage,
  usageSourceLabel,
  type UsageTotals,
} from '@/lib/usage/load-user-usage';
import { formatDateTime } from '@/lib/format/date';

export const dynamic = 'force-dynamic';

function KpiCard({
  title,
  totals,
  budgetLine,
}: {
  title: string;
  totals: UsageTotals;
  budgetLine?: string;
}) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4">
      <div className="text-sm text-gray-500">{title}</div>
      <div className="mt-1 text-2xl font-semibold text-gray-900 tabular-nums">
        {formatUsd(totals.costUsd)}
        {budgetLine ? (
          <span className="ml-1 text-sm font-normal text-gray-500 tabular-nums">{budgetLine}</span>
        ) : null}
      </div>
      <div className="mt-1 text-xs text-gray-500 tabular-nums">
        {totals.invocations.toLocaleString('en-US')} runs · {formatTokens(totals.inputTokens)} in /{' '}
        {formatTokens(totals.outputTokens)} out tokens
      </div>
    </div>
  );
}

export default async function UsagePage() {
  const user = await requireSignedInUser('/usage');
  const usage = await loadUserUsage(user.id);
  // R2 — per-tenant monthly budget (client.config.json spendCeilings.
  // monthlyBudgetUsd). DISPLAY + DIGEST ONLY today: no hard monthly cutoff
  // yet (future work — needs an at-call-time aggregate + a designed lockout
  // UX, not a silent mid-month failure).
  const monthlyBudgetUsd = loadSpendCeilingsConfig().monthlyBudgetUsd;

  return (
    <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">AI usage &amp; receipts</h1>
          <p className="mt-1 text-sm text-gray-600">
            Every AI run in your chats, with its real cost. Rows marked{' '}
            <span className="font-medium">Metered</span> carry figures from the provider&apos;s
            billing ledger; <span className="font-medium">Estimated</span> rows use a local
            heuristic from before metering (or when the ledger was unavailable).
          </p>
        </div>
        <a
          href="/api/usage/export?format=csv"
          className="rounded-md border border-gray-300 bg-white px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
        >
          Export CSV
        </a>
      </div>

      <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <KpiCard
          title={`This month (${usage.currentMonthLabel})`}
          totals={usage.currentMonth}
          budgetLine={monthlyBudgetUsd ? `of $${monthlyBudgetUsd} budget` : undefined}
        />
        <KpiCard title={`Last month (${usage.priorMonthLabel})`} totals={usage.priorMonth} />
        <KpiCard title="All time" totals={usage.allTime} />
      </div>

      {usage.rows.length === 0 ? (
        <div className="mt-8 rounded-lg border border-gray-200 bg-white px-5 py-12 text-center">
          <p className="text-gray-600">No AI usage yet.</p>
          {isChatEnabledForRole(user.role) ? (
            <p className="mt-1 text-sm text-gray-500">
              Start a conversation in{' '}
              <a href="/chat" className="font-medium text-gray-900 hover:underline">
                Chat
              </a>{' '}
              and every run will show up here with its receipt.
            </p>
          ) : (
            <p className="mt-1 text-sm text-gray-500">
              Every AI run made on your behalf will show up here with its receipt.
            </p>
          )}
        </div>
      ) : (
        <div className="mt-8 overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="min-w-full divide-y divide-gray-200 text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-gray-500">
                <th className="px-4 py-3 font-medium">When (UTC)</th>
                <th className="px-4 py-3 font-medium">Chat</th>
                <th className="px-4 py-3 font-medium">Agent</th>
                <th className="px-4 py-3 font-medium">Model</th>
                <th className="px-4 py-3 text-right font-medium">Tokens in</th>
                <th className="px-4 py-3 text-right font-medium">Tokens out</th>
                <th className="px-4 py-3 text-right font-medium">Cost</th>
                <th className="px-4 py-3 font-medium">Source</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {usage.rows.map((row) => (
                <tr key={row.id} className={row.errored ? 'bg-red-50/50' : undefined}>
                  <td className="whitespace-nowrap px-4 py-2 text-gray-600 tabular-nums">
                    {formatDateTime(row.startedAt)}
                  </td>
                  <td className="max-w-[16rem] truncate px-4 py-2 text-gray-900">
                    <a href={`/chat/${row.chatSessionId}`} className="hover:underline">
                      {row.chatSessionName}
                    </a>
                  </td>
                  <td className="whitespace-nowrap px-4 py-2 text-gray-600">{row.agentName}</td>
                  <td className="whitespace-nowrap px-4 py-2 text-gray-600">{row.model}</td>
                  <td className="whitespace-nowrap px-4 py-2 text-right text-gray-600 tabular-nums">
                    {formatTokens(row.inputTokens)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2 text-right text-gray-600 tabular-nums">
                    {formatTokens(row.outputTokens)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2 text-right font-medium text-gray-900 tabular-nums">
                    {formatUsd(row.costUsd)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2">
                    <span
                      className={
                        row.usageSource === 'devjock_billing'
                          ? 'inline-flex rounded-full bg-green-50 px-2 py-0.5 text-xs font-medium text-green-700'
                          : 'inline-flex rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-600'
                      }
                    >
                      {usageSourceLabel(row.usageSource)}
                    </span>
                    {row.errored && (
                      <span className="ml-1 inline-flex rounded-full bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700">
                        error
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {usage.totalRowCount > usage.rows.length && (
            <div className="border-t border-gray-100 px-4 py-3 text-xs text-gray-500">
              Showing the latest {USAGE_PAGE_ROWS.toLocaleString('en-US')} of{' '}
              {usage.totalRowCount.toLocaleString('en-US')} runs — the CSV export contains your full
              history.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
