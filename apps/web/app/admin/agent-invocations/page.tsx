/**
 * /admin/agent-invocations — S81 admin observability surface
 * (FIFTH admin observability surface; clones S77 + S78 + S79 + S80
 * canonical template).
 *
 * Server component, founder-only. Cross-tenant browse over
 * `agent_invocations` with KPIs + multi-filter URL-param-driven slice +
 * paginated table.
 *
 * Unblocks ops debugging of "which DevJock agent call cost the most this
 * month" / "trace this brand-OS validation run's 7 sub-agent calls".
 * Previously admins had to write SQL; today it's a URL.
 *
 * Auth: requireDataStreamAccess('/admin/agent-invocations') redirects unauth → /auth/signin (callback
 * preserved including query string).
 *
 * Pure observability — NO mutations (the S80 first-mutation pattern is
 * established; not every observability surface needs to exercise it).
 * agent_invocations is append-only-by-worker — admin has no legitimate
 * write semantics.
 */

import Link from 'next/link';

import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  Container,
  Heading,
  Stack,
  Text,
} from '@client/ui';

import { notFoundWhileAiOff } from '@/lib/ai-surfaces';
import { requireDataStreamAccess } from '@/lib/auth-helpers';
import {
  loadAgentInvocationsOverview,
  INVOCATIONS_PAGE_SIZE_DEFAULT,
  INVOCATION_BY_AGENT_TOP_N,
  INVOCATION_PARENT_TYPES,
  abbreviateModelId,
  type AdminPeriodPreset,
  type AgentInvocationsOverviewFilters,
  type AgentInvocationsOverviewKpis,
  type AgentInvocationsOverviewRow,
  type InvocationParentType,
} from '@/lib/admin/load-agent-invocations-overview';
import { parseSearchParams } from './_lib/parse-search-params';
import { formatDate, formatDateTime, toYmd } from '@/lib/format/date';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function AdminAgentInvocationsPage({ searchParams }: PageProps) {
  const sp = await searchParams;
  const filters = parseSearchParams(sp);

  const callbackPath = buildCallbackPath(filters);
  const founder = await requireDataStreamAccess(callbackPath);
  notFoundWhileAiOff();

  const overview = await loadAgentInvocationsOverview(filters);

  return (
    <Container className="py-8">
      <Stack className="gap-2 mb-6">
        <Text className="text-sm text-muted-foreground">
          Admin · signed in as <span className="font-medium">{founder.email}</span>
        </Text>
        <Heading className="text-2xl font-semibold">Agent invocations</Heading>
        <Text className="text-sm text-muted-foreground">
          Append-only <code className="font-mono">agent_invocations</code> cost ledger. S81 admin
          surface. Read-only.
        </Text>
      </Stack>

      <Stack className="gap-6">
        <KpiSection kpis={overview.kpis} filters={overview.filters} />
        <FiltersSection filters={overview.filters} />
        <InvocationsTableSection
          rows={overview.rows}
          totalCount={overview.totalCount}
          filters={overview.filters}
        />
      </Stack>
    </Container>
  );
}

// ---------------------------------------------------------------------------
// Callback path + filter URL serialization
// ---------------------------------------------------------------------------

function buildCallbackPath(filters: AgentInvocationsOverviewFilters): string {
  const params = filtersToQuery(filters);
  return params.length === 0 ? '/admin/agent-invocations' : `/admin/agent-invocations?${params}`;
}

function filtersToQuery(
  filters: AgentInvocationsOverviewFilters,
  overrides: Record<string, string> = {}
): string {
  const parts: string[] = [];
  const merged: Record<string, string | undefined> = {
    period: filters.period.preset !== 'trailing_30d' ? filters.period.preset : undefined,
    from: filters.period.preset === 'custom' ? toYmd(filters.period.periodStart) : undefined,
    to: filters.period.preset === 'custom' ? toYmd(filters.period.periodEnd) : undefined,
    agentId: filters.agentId,
    model: filters.model,
    parentType: filters.parentType,
    parentId: filters.parentId !== undefined ? String(filters.parentId) : undefined,
    errorOnly: filters.errorOnly ? '1' : undefined,
    page: filters.page > 1 ? String(filters.page) : undefined,
    pageSize:
      filters.pageSize !== INVOCATIONS_PAGE_SIZE_DEFAULT ? String(filters.pageSize) : undefined,
    ...overrides,
  };
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  }
  return parts.join('&');
}

// ---------------------------------------------------------------------------
// KPI section
// ---------------------------------------------------------------------------

function KpiSection({
  kpis,
  filters,
}: {
  kpis: AgentInvocationsOverviewKpis;
  filters: AgentInvocationsOverviewFilters;
}) {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        <PeriodKpiCard
          period={filters.period.preset}
          from={filters.period.periodStart}
          to={filters.period.periodEnd}
        />
        <KpiCard
          label="Invocations in period"
          value={kpis.totalInvocations.toLocaleString()}
          sublabel="all agent ids"
        />
        <KpiCard
          label="Total cost (USD)"
          value={`$${kpis.totalCostUsd.toFixed(4)}`}
          sublabel="SUM(cost_usd)"
        />
        <KpiCard
          label="Tokens (in / out)"
          value={`${kpis.totalInputTokens.toLocaleString()} / ${kpis.totalOutputTokens.toLocaleString()}`}
          sublabel="combined token throughput"
        />
        <KpiCard
          label="Error count"
          value={kpis.errorCount.toLocaleString()}
          sublabel="errorMessage IS NOT NULL"
          accent={kpis.errorCount > 0 ? 'negative' : 'positive'}
        />
      </div>
      <ByAgentBadges byAgent={kpis.byAgent} distinctAgentIdCount={kpis.distinctAgentIdCount} />
      <ByParentTypeBadges byParentType={kpis.byParentType} />
    </div>
  );
}

function PeriodKpiCard({ period, from, to }: { period: AdminPeriodPreset; from: Date; to: Date }) {
  const label = {
    current_month: 'Current month',
    trailing_30d: 'Trailing 30 days',
    trailing_90d: 'Trailing 90 days',
    trailing_year: 'Trailing year',
    custom: 'Custom range',
  }[period];
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="text-xs text-muted-foreground uppercase tracking-wide">Period</div>
        <div className="mt-1 text-lg font-semibold">{label}</div>
        <div className="text-xs text-muted-foreground mt-1 font-mono">
          {formatDate(from)} → {formatDate(to)}
        </div>
      </CardContent>
    </Card>
  );
}

function KpiCard({
  label,
  value,
  sublabel,
  accent = 'neutral',
}: {
  label: string;
  value: string;
  sublabel: string;
  accent?: 'neutral' | 'positive' | 'negative';
}) {
  const colorClass =
    accent === 'positive' ? 'text-green-700' : accent === 'negative' ? 'text-red-700' : '';
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="text-xs text-muted-foreground uppercase tracking-wide">{label}</div>
        <div className={`mt-1 text-2xl font-semibold ${colorClass}`}>{value}</div>
        <div className="text-xs text-muted-foreground mt-1">{sublabel}</div>
      </CardContent>
    </Card>
  );
}

function ByAgentBadges({
  byAgent,
  distinctAgentIdCount,
}: {
  byAgent: AgentInvocationsOverviewKpis['byAgent'];
  distinctAgentIdCount: number;
}) {
  const overflowCount = Math.max(0, distinctAgentIdCount - INVOCATION_BY_AGENT_TOP_N);
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="text-xs text-muted-foreground uppercase tracking-wide mb-3">
          By agent id (top {INVOCATION_BY_AGENT_TOP_N} by count)
        </div>
        {byAgent.length === 0 ? (
          <Text className="text-sm text-muted-foreground">No invocations in period.</Text>
        ) : (
          <div className="flex flex-wrap gap-2">
            {byAgent.map((slice) => (
              <span
                key={slice.agentId}
                className="inline-flex flex-col items-start gap-0.5 px-2.5 py-1 rounded text-xs bg-blue-100 text-blue-800"
              >
                <span className="font-mono font-semibold">{slice.agentId}</span>
                <span className="font-mono text-[10px]">
                  {slice.rowCount} · ${slice.totalCostUsd.toFixed(4)}
                </span>
              </span>
            ))}
          </div>
        )}
        {overflowCount > 0 && (
          <Text className="text-xs text-muted-foreground mt-3">
            and {overflowCount} more agent id{overflowCount === 1 ? '' : 's'} not shown
          </Text>
        )}
      </CardContent>
    </Card>
  );
}

function ByParentTypeBadges({
  byParentType,
}: {
  byParentType: Record<InvocationParentType, number>;
}) {
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="text-xs text-muted-foreground uppercase tracking-wide mb-3">
          By parent type
        </div>
        <div className="flex flex-wrap gap-2">
          {INVOCATION_PARENT_TYPES.map((t) => (
            <span
              key={t}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-mono ${parentTypeBadgeClass(t)}`}
            >
              <span>{t}</span>
              <span className="font-semibold">{byParentType[t]}</span>
            </span>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

function parentTypeBadgeClass(t: InvocationParentType): string {
  switch (t) {
    case 'chat_session':
      return 'bg-blue-100 text-blue-800';
    case 'user':
      return 'bg-muted text-foreground';
  }
}

// ---------------------------------------------------------------------------
// Filters section
// ---------------------------------------------------------------------------

function FiltersSection({ filters }: { filters: AgentInvocationsOverviewFilters }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Filters</CardTitle>
        <CardDescription>
          Period + agent id + model + parent type + parent id + error-only. All combinable via URL
          search params (deep-linkable).
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          method="get"
          action="/admin/agent-invocations"
          className="grid grid-cols-1 md:grid-cols-4 gap-3 text-sm"
        >
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Period</span>
            <select
              name="period"
              defaultValue={filters.period.preset}
              className="border rounded px-2 py-1 bg-background"
            >
              <option value="trailing_30d">Trailing 30 days</option>
              <option value="current_month">Current month</option>
              <option value="trailing_90d">Trailing 90 days</option>
              <option value="trailing_year">Trailing year</option>
              <option value="custom">Custom</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">From (UTC, custom only)</span>
            <input
              type="date"
              name="from"
              defaultValue={
                filters.period.preset === 'custom' ? toYmd(filters.period.periodStart) : ''
              }
              className="border rounded px-2 py-1 bg-background"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">To (UTC, custom only)</span>
            <input
              type="date"
              name="to"
              defaultValue={
                filters.period.preset === 'custom' ? toYmd(filters.period.periodEnd) : ''
              }
              className="border rounded px-2 py-1 bg-background"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Agent id</span>
            <input
              type="text"
              name="agentId"
              defaultValue={filters.agentId ?? ''}
              placeholder="e.g. compliance-guardian"
              className="border rounded px-2 py-1 bg-background font-mono"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Model (exact match)</span>
            <input
              type="text"
              name="model"
              defaultValue={filters.model ?? ''}
              placeholder="e.g. claude-haiku-4-5-20251001"
              className="border rounded px-2 py-1 bg-background font-mono"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Parent type</span>
            <select
              name="parentType"
              defaultValue={filters.parentType ?? ''}
              className="border rounded px-2 py-1 bg-background"
            >
              <option value="">any</option>
              {INVOCATION_PARENT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Parent id (requires parent type)</span>
            <input
              type="number"
              name="parentId"
              defaultValue={filters.parentId ?? ''}
              placeholder="e.g. 42"
              className="border rounded px-2 py-1 bg-background"
              min={1}
            />
          </label>
          <label className="flex flex-row items-center gap-2 mt-5">
            <input
              type="checkbox"
              name="errorOnly"
              value="1"
              defaultChecked={filters.errorOnly ?? false}
            />
            <span className="text-xs text-muted-foreground">Error only</span>
          </label>
          <div className="md:col-span-4 flex gap-2">
            <button
              type="submit"
              className="px-3 py-1.5 rounded bg-primary text-primary-foreground text-sm font-medium hover:opacity-90"
            >
              Apply
            </button>
            <Link
              href="/admin/agent-invocations"
              className="px-3 py-1.5 rounded border text-sm font-medium hover:bg-muted"
            >
              Reset
            </Link>
            <a
              href={`/api/admin/agent-invocations/export?${filtersToQuery(filters, { format: 'csv' })}`}
              className="px-3 py-1.5 rounded border text-sm font-medium hover:bg-muted ml-auto"
            >
              Export CSV
            </a>
            <a
              href={`/api/admin/agent-invocations/export?${filtersToQuery(filters, { format: 'json' })}`}
              className="px-3 py-1.5 rounded border text-sm font-medium hover:bg-muted"
            >
              Export JSON
            </a>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Invocations table section
// ---------------------------------------------------------------------------

function InvocationsTableSection({
  rows,
  totalCount,
  filters,
}: {
  rows: AgentInvocationsOverviewRow[];
  totalCount: number;
  filters: AgentInvocationsOverviewFilters;
}) {
  const startIdx = totalCount === 0 ? 0 : (filters.page - 1) * filters.pageSize + 1;
  const endIdx = Math.min(filters.page * filters.pageSize, totalCount);
  const totalPages = totalCount === 0 ? 1 : Math.ceil(totalCount / filters.pageSize);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Invocations</CardTitle>
        <CardDescription>
          {totalCount === 0
            ? 'No matching invocations.'
            : `${startIdx}–${endIdx} of ${totalCount.toLocaleString()} (page ${filters.page} of ${totalPages})`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <Text className="text-sm text-muted-foreground">
            No invocations in this period match the current filters.
          </Text>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="text-left text-muted-foreground border-b border-border">
                  <th className="py-2 pr-3">Started at</th>
                  <th className="py-2 pr-3">Agent</th>
                  <th className="py-2 pr-3">Model</th>
                  <th className="py-2 pr-3">Parent</th>
                  <th className="py-2 pr-3">Tokens (in / out)</th>
                  <th className="py-2 pr-3">Cost</th>
                  <th className="py-2 pr-3">Duration</th>
                  <th className="py-2 pr-3">Outcome</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <InvocationRow key={r.invocation.id} row={r} />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {totalPages > 1 && <PaginationControls filters={filters} totalPages={totalPages} />}
      </CardContent>
    </Card>
  );
}

function InvocationRow({ row }: { row: AgentInvocationsOverviewRow }) {
  const inv = row.invocation;
  const rowClass =
    row.outcome === 'error'
      ? 'bg-red-50 border-b border-border last:border-b-0 align-top'
      : 'border-b border-border last:border-b-0 align-top';
  const cost = `$${Number.parseFloat(String(inv.costUsd ?? '0')).toFixed(4)}`;
  const durationDisplay = row.durationMs === null ? '—' : `${row.durationMs.toLocaleString()} ms`;

  return (
    <tr className={rowClass}>
      <td className="py-2 pr-3 font-mono text-muted-foreground whitespace-nowrap">
        <Link
          href={`/admin/agent-invocations/${String(inv.id)}`}
          className="underline hover:no-underline"
        >
          {formatDateTime(inv.startedAt)}
        </Link>
        <div className="text-[10px] text-muted-foreground">invocation#{String(inv.id)}</div>
      </td>
      <td className="py-2 pr-3 font-mono">{inv.agentId}</td>
      <td className="py-2 pr-3 font-mono text-[10px]" title={inv.model}>
        {abbreviateModelId(inv.model)}
      </td>
      <td className="py-2 pr-3">
        {row.parent.drilldownUrl ? (
          <Link href={row.parent.drilldownUrl} className="underline hover:no-underline font-mono">
            {row.parent.display}
          </Link>
        ) : (
          <span className="font-mono">{row.parent.display}</span>
        )}
      </td>
      <td className="py-2 pr-3 font-mono">
        {inv.inputTokens.toLocaleString()} / {inv.outputTokens.toLocaleString()}
      </td>
      <td className="py-2 pr-3 font-mono">{cost}</td>
      <td className="py-2 pr-3 font-mono">{durationDisplay}</td>
      <td className="py-2 pr-3">
        <OutcomeBadge outcome={row.outcome} />
      </td>
    </tr>
  );
}

function OutcomeBadge({ outcome }: { outcome: 'ok' | 'error' }) {
  const cls = outcome === 'error' ? 'bg-red-100 text-red-800' : 'bg-green-100 text-green-800';
  return (
    <span className={`inline-block px-2 py-0.5 rounded font-mono text-[10px] ${cls}`}>
      {outcome}
    </span>
  );
}

function PaginationControls({
  filters,
  totalPages,
}: {
  filters: AgentInvocationsOverviewFilters;
  totalPages: number;
}) {
  const prevQuery = filtersToQuery(filters, { page: String(Math.max(1, filters.page - 1)) });
  const nextQuery = filtersToQuery(filters, {
    page: String(Math.min(totalPages, filters.page + 1)),
  });
  const prevHref = `/admin/agent-invocations${prevQuery ? `?${prevQuery}` : ''}`;
  const nextHref = `/admin/agent-invocations${nextQuery ? `?${nextQuery}` : ''}`;
  return (
    <div className="flex items-center justify-between mt-3 text-sm">
      {filters.page > 1 ? (
        <Link href={prevHref} className="px-3 py-1.5 rounded border hover:bg-muted">
          ← Previous
        </Link>
      ) : (
        <span className="px-3 py-1.5 rounded border text-muted-foreground opacity-50">
          ← Previous
        </span>
      )}
      <span className="text-muted-foreground">
        Page {filters.page} of {totalPages}
      </span>
      {filters.page < totalPages ? (
        <Link href={nextHref} className="px-3 py-1.5 rounded border hover:bg-muted">
          Next →
        </Link>
      ) : (
        <span className="px-3 py-1.5 rounded border text-muted-foreground opacity-50">Next →</span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Date helpers
// ---------------------------------------------------------------------------
