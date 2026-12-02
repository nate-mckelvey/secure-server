/**
 * apps/web/lib/usage/load-user-usage.ts
 *
 * R1 (promise-audit Wave 2) — query helper for the customer-facing /usage
 * receipts page. The brand promise is "every AI run, with a receipt"; since
 * migration 0002 the `agent_invocations` ledger carries DevJock's REAL
 * billing figures (8-decimal `cost_usd`, `usage_source='devjock_billing'`),
 * so this helper surfaces the signed-in user's own rows — no more
 * founder-only visibility.
 *
 * Tenant scoping:
 *   `agent_invocations` is inherited-scoped (parent=chat_sessions); every
 *   query here innerJoins `chat_sessions` and filters
 *   `chat_sessions.owner_user_id = <the signed-in user>`, which satisfies
 *   both halves of the require-tenant-scope eslint rule (join to declared
 *   parent + row-owner key on the user-scoped parent). Rows attributed
 *   directly to `agent_invocations.user_id` (admin/internal calls with no
 *   chat session) are deliberately OUT of scope for this surface — the spec
 *   is "your chats' receipts", and userId-attributed rows are internal ops
 *   traffic, not customer conversations.
 *
 * Month semantics:
 *   UTC calendar months, matching the admin `current_month` period preset
 *   (apps/web/lib/admin/_lib/resolve-admin-period.ts). One convention for
 *   "this month" across the whole app beats a second, subtly different one.
 *
 * Soft-deleted rows (`deleted_at IS NOT NULL`, GDPR-erasure cascade) are
 * excluded everywhere.
 *
 * Pure helpers (`monthWindowUtc`, `usageSourceLabel`, `formatUsd`,
 * `formatTokens`, `sumTotals`) are exported for direct unit testing.
 */

import {
  db,
  agentInvocations,
  chatSessions,
  and,
  desc,
  eq,
  gte,
  isNull,
  lt,
  sql,
} from '@client/db';

/** Latest-N cap for the on-page table; CSV export serves the full history. */
export const USAGE_PAGE_ROWS = 100;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface UsageRow {
  id: number;
  agentId: string;
  agentName: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Verbatim decimal string from the ledger (8 decimal places). */
  costUsd: string;
  usageSource: string | null;
  chatSessionId: number;
  chatSessionName: string;
  startedAt: Date;
  completedAt: Date | null;
  errored: boolean;
}

export interface UsageTotals {
  invocations: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

export interface UserUsage {
  rows: UsageRow[];
  /** Total row count across all time (page shows at most USAGE_PAGE_ROWS). */
  totalRowCount: number;
  currentMonth: UsageTotals;
  priorMonth: UsageTotals;
  allTime: UsageTotals;
  /** 'YYYY-MM' labels for the two month windows (UTC). */
  currentMonthLabel: string;
  priorMonthLabel: string;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export interface MonthWindow {
  start: Date;
  end: Date;
  /** 'YYYY-MM' */
  label: string;
}

/**
 * UTC calendar-month window containing `now`, shifted by `offsetMonths`
 * (0 = current month, -1 = prior month). Half-open [start, end).
 */
export function monthWindowUtc(now: Date, offsetMonths: number): MonthWindow {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + offsetMonths;
  const start = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0));
  const label = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}`;
  return { start, end, label };
}

/**
 * Honest real-vs-estimate labeling for the usage_source column:
 *   'devjock_billing' → figures came from the provider's billing ledger.
 *   'char_based'      → local character-count heuristic.
 *   null              → row predates source tracking; heuristic figures.
 */
export function usageSourceLabel(source: string | null | undefined): string {
  if (source === 'devjock_billing') return 'Metered';
  if (source === 'char_based') return 'Estimated';
  return 'Estimated (legacy)';
}

/**
 * Render a ledger cost for display. Costs on cheap models run well below
 * $0.001, so fixed 2-decimal rendering would show $0.00 for real spend —
 * dishonest on a receipts page. Rule: >= $0.01 renders with 2 decimals;
 * anything smaller (but non-zero) renders with the full 8; exact zero is
 * "$0.00".
 */
export function formatUsd(value: number | string): string {
  const n = typeof value === 'string' ? Number(value) : value;
  if (!Number.isFinite(n) || n === 0) return '$0.00';
  if (Math.abs(n) >= 0.01) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(8)}`;
}

/** Thousands-separated token count (en-US grouping, deterministic). */
export function formatTokens(n: number): string {
  return new Intl.NumberFormat('en-US').format(n);
}

/**
 * Fold raw SQL aggregate output (strings/nulls) into a UsageTotals. SQL
 * SUM over a decimal column returns a string; COUNT returns a number-ish.
 */
export function sumTotals(row: {
  invocations: unknown;
  costUsd: unknown;
  inputTokens: unknown;
  outputTokens: unknown;
}): UsageTotals {
  return {
    invocations: Number(row.invocations ?? 0),
    costUsd: Number(row.costUsd ?? 0),
    inputTokens: Number(row.inputTokens ?? 0),
    outputTokens: Number(row.outputTokens ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

function ownershipWhere(userId: number) {
  return and(eq(chatSessions.ownerUserId, userId), isNull(agentInvocations.deletedAt));
}

async function totalsInWindow(userId: number, window?: MonthWindow): Promise<UsageTotals> {
  const conds = [ownershipWhere(userId)];
  if (window) {
    conds.push(
      and(gte(agentInvocations.startedAt, window.start), lt(agentInvocations.startedAt, window.end))
    );
  }
  const rows = await db
    .select({
      invocations: sql<number>`COUNT(*)`,
      costUsd: sql<string>`COALESCE(SUM(${agentInvocations.costUsd}), 0)`,
      inputTokens: sql<number>`COALESCE(SUM(${agentInvocations.inputTokens}), 0)`,
      outputTokens: sql<number>`COALESCE(SUM(${agentInvocations.outputTokens}), 0)`,
    })
    .from(agentInvocations)
    .innerJoin(chatSessions, eq(agentInvocations.chatSessionId, chatSessions.id))
    .where(and(...conds));
  return sumTotals(rows[0] ?? { invocations: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 });
}

async function loadRows(userId: number, limit?: number): Promise<UsageRow[]> {
  const base = db
    .select({
      id: agentInvocations.id,
      agentId: agentInvocations.agentId,
      agentName: agentInvocations.agentName,
      model: agentInvocations.model,
      inputTokens: agentInvocations.inputTokens,
      outputTokens: agentInvocations.outputTokens,
      costUsd: agentInvocations.costUsd,
      usageSource: agentInvocations.usageSource,
      chatSessionId: chatSessions.id,
      chatSessionName: chatSessions.name,
      startedAt: agentInvocations.startedAt,
      completedAt: agentInvocations.completedAt,
      errorMessage: agentInvocations.errorMessage,
    })
    .from(agentInvocations)
    .innerJoin(chatSessions, eq(agentInvocations.chatSessionId, chatSessions.id))
    .where(ownershipWhere(userId))
    .orderBy(desc(agentInvocations.startedAt), desc(agentInvocations.id));

  const raw = limit !== undefined ? await base.limit(limit) : await base;

  return raw.map((r) => ({
    id: Number(r.id),
    agentId: r.agentId,
    agentName: r.agentName,
    model: r.model,
    inputTokens: Number(r.inputTokens ?? 0),
    outputTokens: Number(r.outputTokens ?? 0),
    costUsd: String(r.costUsd ?? '0'),
    usageSource: r.usageSource ?? null,
    chatSessionId: Number(r.chatSessionId),
    chatSessionName: r.chatSessionName,
    startedAt: r.startedAt,
    completedAt: r.completedAt ?? null,
    errored: r.errorMessage !== null && r.errorMessage !== undefined,
  }));
}

/**
 * Load the /usage page dataset for one signed-in user: latest
 * USAGE_PAGE_ROWS rows + monthly/all-time rollups.
 */
export async function loadUserUsage(userId: number, now = new Date()): Promise<UserUsage> {
  const currentWindow = monthWindowUtc(now, 0);
  const priorWindow = monthWindowUtc(now, -1);

  const [rows, allTime, currentMonth, priorMonth] = await Promise.all([
    loadRows(userId, USAGE_PAGE_ROWS),
    totalsInWindow(userId),
    totalsInWindow(userId, currentWindow),
    totalsInWindow(userId, priorWindow),
  ]);

  return {
    rows,
    totalRowCount: allTime.invocations,
    currentMonth,
    priorMonth,
    allTime,
    currentMonthLabel: currentWindow.label,
    priorMonthLabel: priorWindow.label,
  };
}

/**
 * Full-history rows for the CSV export route (caller caps at
 * EXPORT_MAX_ROWS + 1 to detect over-cap).
 */
export async function loadAllUserUsageRows(userId: number, limit: number): Promise<UsageRow[]> {
  return loadRows(userId, limit);
}
