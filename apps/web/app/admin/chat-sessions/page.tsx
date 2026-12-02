/**
 * /admin/chat-sessions — S84 admin observability surface (SEVENTH admin
 * observability surface; SECOND surface inheriting BOTH S81 browse + S82
 * egress templates from day one).
 *
 * Server component, founder-only. Cross-tenant browse over `chat_sessions`
 * with KPIs + filters (period on lastMessageAt / status / clientId /
 * nameLike) + paginated table + per-row drilldown to detail view.
 *
 * Pure observability — NO mutations (chat_sessions is managed by the chat
 * orchestrator + user-facing flow; admin has no legitimate write semantics).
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
import { requireFounder } from '@/lib/auth-helpers';
import {
  loadChatSessionsOverview,
  CHAT_SESSIONS_PAGE_SIZE_DEFAULT,
  CHAT_SESSION_STATUSES,
  type AdminPeriodPreset,
  type ChatSessionsOverviewFilters,
  type ChatSessionsOverviewKpis,
  type ChatSessionsOverviewRow,
} from '@/lib/admin/load-chat-sessions-overview';
import type { ChatSessionStatus } from '@client/db';
import { parseSearchParams } from './_lib/parse-search-params';
import { formatDate, formatDateTime, toYmd } from '@/lib/format/date';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function AdminChatSessionsPage({ searchParams }: PageProps) {
  const sp = await searchParams;
  const filters = parseSearchParams(sp);

  const callbackPath = buildCallbackPath(filters);
  const founder = await requireFounder(callbackPath);
  notFoundWhileAiOff();

  const overview = await loadChatSessionsOverview(filters);

  return (
    <Container className="py-8">
      <Stack className="gap-2 mb-6">
        <Text className="text-sm text-muted-foreground">
          Admin · signed in as <span className="font-medium">{founder.email}</span>
        </Text>
        <Heading className="text-2xl font-semibold">Chat sessions</Heading>
        <Text className="text-sm text-muted-foreground">
          Browse <code className="font-mono">chat_sessions</code> by last-message activity. S84
          admin surface. Read-only.
        </Text>
      </Stack>

      <Stack className="gap-6">
        <KpiSection kpis={overview.kpis} filters={overview.filters} />
        <FiltersSection filters={overview.filters} />
        <SessionsTableSection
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

function buildCallbackPath(filters: ChatSessionsOverviewFilters): string {
  const params = filtersToQuery(filters);
  return params.length === 0 ? '/admin/chat-sessions' : `/admin/chat-sessions?${params}`;
}

function filtersToQuery(
  filters: ChatSessionsOverviewFilters,
  overrides: Record<string, string> = {}
): string {
  const parts: string[] = [];
  const merged: Record<string, string | undefined> = {
    period: filters.period.preset !== 'trailing_30d' ? filters.period.preset : undefined,
    from: filters.period.preset === 'custom' ? toYmd(filters.period.periodStart) : undefined,
    to: filters.period.preset === 'custom' ? toYmd(filters.period.periodEnd) : undefined,
    status: filters.status,
    clientId: filters.clientId !== undefined ? String(filters.clientId) : undefined,
    nameLike: filters.nameLike,
    page: filters.page > 1 ? String(filters.page) : undefined,
    pageSize:
      filters.pageSize !== CHAT_SESSIONS_PAGE_SIZE_DEFAULT ? String(filters.pageSize) : undefined,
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
  kpis: ChatSessionsOverviewKpis;
  filters: ChatSessionsOverviewFilters;
}) {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <PeriodKpiCard
          period={filters.period.preset}
          from={filters.period.periodStart}
          to={filters.period.periodEnd}
        />
        <KpiCard
          label="Sessions in period"
          value={kpis.totalSessions.toLocaleString()}
          sublabel="lastMessageAt in window"
        />
        <KpiCard
          label="Distinct clients"
          value={kpis.distinctClientIdCount.toLocaleString()}
          sublabel="COUNT(DISTINCT client_id)"
        />
        <KpiCard
          label="Distinct owners"
          value={kpis.distinctOwnerUserIdCount.toLocaleString()}
          sublabel="COUNT(DISTINCT owner_user_id)"
        />
      </div>
      <ByStatusBadges byStatus={kpis.byStatus} />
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

function KpiCard({ label, value, sublabel }: { label: string; value: string; sublabel: string }) {
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="text-xs text-muted-foreground uppercase tracking-wide">{label}</div>
        <div className="mt-1 text-2xl font-semibold">{value}</div>
        <div className="text-xs text-muted-foreground mt-1">{sublabel}</div>
      </CardContent>
    </Card>
  );
}

function ByStatusBadges({ byStatus }: { byStatus: Record<ChatSessionStatus, number> }) {
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="text-xs text-muted-foreground uppercase tracking-wide mb-3">By status</div>
        <div className="flex flex-wrap gap-2">
          {CHAT_SESSION_STATUSES.map((s) => (
            <span
              key={s}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-mono ${statusBadgeClass(s)}`}
            >
              <span>{s}</span>
              <span className="font-semibold">{byStatus[s]}</span>
            </span>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

function statusBadgeClass(s: ChatSessionStatus): string {
  switch (s) {
    case 'active':
      return 'bg-green-100 text-green-800';
    case 'archived':
      return 'bg-muted text-foreground';
  }
}

// ---------------------------------------------------------------------------
// Filters section
// ---------------------------------------------------------------------------

function FiltersSection({ filters }: { filters: ChatSessionsOverviewFilters }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Filters</CardTitle>
        <CardDescription>
          Period (lastMessageAt) + status + clientId + name. All combinable via URL search params
          (deep-linkable).
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          method="get"
          action="/admin/chat-sessions"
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
            <span className="text-xs text-muted-foreground">Status</span>
            <select
              name="status"
              defaultValue={filters.status ?? ''}
              className="border rounded px-2 py-1 bg-background"
            >
              <option value="">any</option>
              {CHAT_SESSION_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Client ID</span>
            <input
              type="number"
              name="clientId"
              defaultValue={filters.clientId ?? ''}
              placeholder="e.g. 42"
              className="border rounded px-2 py-1 bg-background"
              min={1}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Name contains</span>
            <input
              type="text"
              name="nameLike"
              defaultValue={filters.nameLike ?? ''}
              placeholder="case-insensitive"
              className="border rounded px-2 py-1 bg-background"
              maxLength={100}
            />
          </label>
          <div className="md:col-span-4 flex gap-2">
            <button
              type="submit"
              className="px-3 py-1.5 rounded bg-primary text-primary-foreground text-sm font-medium hover:opacity-90"
            >
              Apply
            </button>
            <Link
              href="/admin/chat-sessions"
              className="px-3 py-1.5 rounded border text-sm font-medium hover:bg-muted"
            >
              Reset
            </Link>
            <a
              href={`/api/admin/chat-sessions/export?${filtersToQuery(filters, { format: 'csv' })}`}
              className="px-3 py-1.5 rounded border text-sm font-medium hover:bg-muted ml-auto"
            >
              Export CSV
            </a>
            <a
              href={`/api/admin/chat-sessions/export?${filtersToQuery(filters, { format: 'json' })}`}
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
// Sessions table section
// ---------------------------------------------------------------------------

function SessionsTableSection({
  rows,
  totalCount,
  filters,
}: {
  rows: ChatSessionsOverviewRow[];
  totalCount: number;
  filters: ChatSessionsOverviewFilters;
}) {
  const startIdx = totalCount === 0 ? 0 : (filters.page - 1) * filters.pageSize + 1;
  const endIdx = Math.min(filters.page * filters.pageSize, totalCount);
  const totalPages = totalCount === 0 ? 1 : Math.ceil(totalCount / filters.pageSize);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Sessions</CardTitle>
        <CardDescription>
          {totalCount === 0
            ? 'No matching sessions.'
            : `${startIdx}–${endIdx} of ${totalCount.toLocaleString()} (page ${filters.page} of ${totalPages})`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <Text className="text-sm text-muted-foreground">
            No sessions in this period match the current filters.
          </Text>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="text-left text-muted-foreground border-b border-border">
                  <th className="py-2 pr-3">Session</th>
                  <th className="py-2 pr-3">Name</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Owner</th>
                  <th className="py-2 pr-3">Client</th>
                  <th className="py-2 pr-3">Last message</th>
                  <th className="py-2 pr-3">Invocations</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <SessionRow key={String(r.session.id)} row={r} />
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

function SessionRow({ row }: { row: ChatSessionsOverviewRow }) {
  const s = row.session;
  return (
    <tr className="border-b border-border last:border-b-0 align-top">
      <td className="py-2 pr-3 font-mono whitespace-nowrap">
        <Link
          href={`/admin/chat-sessions/${String(s.id)}`}
          className="underline hover:no-underline"
        >
          chat_session#{String(s.id)}
        </Link>
        <div className="text-[10px] text-muted-foreground">
          {formatDateTime(s.createdAt)} created
        </div>
      </td>
      <td className="py-2 pr-3 break-all">{s.name}</td>
      <td className="py-2 pr-3">
        <StatusBadge status={s.status} />
      </td>
      <td className="py-2 pr-3 font-mono text-[11px] break-all">
        {row.owner ? (
          <Link
            href={`/admin/users/${String(row.owner.userId)}`}
            className="underline hover:no-underline"
          >
            {row.owner.email}
          </Link>
        ) : (
          <span className="text-muted-foreground">user#{String(s.ownerUserId)}</span>
        )}
      </td>
      <td className="py-2 pr-3 font-mono text-[11px]">
        {row.client ? (
          <Link href="/admin/company-account" className="underline hover:no-underline">
            client#{String(row.client.clientId)}{' '}
            <span className="text-muted-foreground">({row.client.name})</span>
          </Link>
        ) : s.clientId !== null && s.clientId !== undefined ? (
          <Link
            href="/admin/company-account"
            className="underline hover:no-underline text-muted-foreground"
          >
            client#{String(s.clientId)}
          </Link>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </td>
      <td className="py-2 pr-3 font-mono text-[11px] text-muted-foreground whitespace-nowrap">
        {formatDateTime(s.lastMessageAt)}
      </td>
      <td className="py-2 pr-3 font-mono text-right">{row.linkedInvocationsCount}</td>
    </tr>
  );
}

function StatusBadge({ status }: { status: ChatSessionStatus }) {
  const cls = statusBadgeClass(status);
  return (
    <span className={`inline-block px-2 py-0.5 rounded font-mono text-[10px] ${cls}`}>
      {status}
    </span>
  );
}

function PaginationControls({
  filters,
  totalPages,
}: {
  filters: ChatSessionsOverviewFilters;
  totalPages: number;
}) {
  const prevQuery = filtersToQuery(filters, { page: String(Math.max(1, filters.page - 1)) });
  const nextQuery = filtersToQuery(filters, {
    page: String(Math.min(totalPages, filters.page + 1)),
  });
  const prevHref = `/admin/chat-sessions${prevQuery ? `?${prevQuery}` : ''}`;
  const nextHref = `/admin/chat-sessions${nextQuery ? `?${nextQuery}` : ''}`;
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
