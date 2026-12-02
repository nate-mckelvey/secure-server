/**
 * /admin/audit-log — S144 Path BU. 17th admin observability surface.
 *
 * Forever-historical browse over the audit_log table. Companion to
 * /admin/queues dead letters (filtered to dead-letter rows), /admin/
 * scheduler-crons (S133; per-cron mini-feed), and /admin/blog-archive
 * (S143; the cron + admin retrigger mini-feed). This is the broad surface
 * those narrower views drill INTO.
 *
 * Pure observability — NO Server Actions. Per-row mutations are owned by
 * the daily-audit-log-redaction cron (S144); admin only reads.
 *
 * Auth: requireFounder() redirects unauth to /auth/signin (callback
 * preserved including query string) and returns notFound() for non-founders.
 */

import Link from 'next/link';

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Container,
  Heading,
  Stack,
  Text,
} from '@client/ui';

import { requireFounder } from '@/lib/auth-helpers';
import {
  loadAuditLogOverview,
  AUDIT_LOG_PAGE_SIZE_DEFAULT,
  REDACTED_FILTER_VALUES,
  type AdminPeriodPreset,
  type AuditLogOverviewFilters,
  type AuditLogOverviewKpis,
  type AuditLogOverviewRow,
} from '@/lib/admin/load-audit-log-overview';
import { parseSearchParams } from './_lib/parse-search-params';
import { formatDate, formatDateTime, toYmd } from '@/lib/format/date';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function AdminAuditLogPage({ searchParams }: PageProps) {
  const sp = await searchParams;
  const filters = parseSearchParams(sp);

  const callbackPath = buildCallbackPath(filters);
  const founder = await requireFounder(callbackPath);

  const result = await loadAuditLogOverview(filters);

  return (
    <Container className="py-8">
      <Stack className="gap-2 mb-6">
        <Text className="text-sm text-muted-foreground">
          Admin · signed in as <span className="font-medium">{founder.email}</span>
        </Text>
        <Heading className="text-2xl font-semibold">Audit log</Heading>
        <Text className="text-sm text-muted-foreground">
          Forever-historical browse over <code className="font-mono">audit_log</code>. Spans every
          writer (cron handlers, orchestrator effects, admin Server Actions, auth events). Per-row
          redaction state reflects the <code className="font-mono">daily-audit-log-redaction</code>{' '}
          cron (04:00 ET daily); rows past the 30-day window with{' '}
          <code className="font-mono">redacted_at IS NULL</code> surface as backlog in the KPI
          strip. Companion to{' '}
          <Link href="/admin/queues?tab=dead-letters" className="underline">
            /admin/queues (dead letters)
          </Link>{' '}
          (dead-letter rows) and{' '}
          <Link href="/admin/scheduler-crons" className="underline">
            /admin/scheduler-crons
          </Link>{' '}
          (per-cron mini-feeds).
        </Text>
      </Stack>

      <Stack className="gap-6">
        <KpiSection kpis={result.kpis} filters={result.filters} />
        <FiltersSection filters={result.filters} />
        <AuditLogList
          rows={result.rows}
          totalCount={result.totalCount}
          filters={result.filters}
          filtersToQuery={filtersToQuery}
        />
      </Stack>
    </Container>
  );
}

function buildCallbackPath(filters: AuditLogOverviewFilters): string {
  const params = filtersToQuery(filters);
  return params.length === 0 ? '/admin/audit-log' : `/admin/audit-log?${params}`;
}

function filtersToQuery(
  filters: AuditLogOverviewFilters,
  overrides: Record<string, string> = {}
): string {
  const parts: string[] = [];
  const merged: Record<string, string | undefined> = {
    period: filters.period.preset !== 'trailing_30d' ? filters.period.preset : undefined,
    from: filters.period.preset === 'custom' ? toYmd(filters.period.periodStart) : undefined,
    to: filters.period.preset === 'custom' ? toYmd(filters.period.periodEnd) : undefined,
    actionTypePrefix: filters.actionTypePrefix,
    actorUserId: filters.actorUserId !== undefined ? String(filters.actorUserId) : undefined,
    targetType: filters.targetType,
    redactedFilter: filters.redactedFilter !== 'all' ? filters.redactedFilter : undefined,
    page: filters.page > 1 ? String(filters.page) : undefined,
    pageSize:
      filters.pageSize !== AUDIT_LOG_PAGE_SIZE_DEFAULT ? String(filters.pageSize) : undefined,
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
  kpis: AuditLogOverviewKpis;
  filters: AuditLogOverviewFilters;
}) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      <PeriodKpiCard
        period={filters.period.preset}
        from={filters.period.periodStart}
        to={filters.period.periodEnd}
      />
      <KpiCard
        label="Total rows"
        value={String(kpis.totalRows)}
        sublabel="matching filters in period"
      />
      <KpiCard
        label="Redacted"
        value={String(kpis.redactedCount)}
        sublabel="redacted_at IS NOT NULL in period"
      />
      <KpiCard
        label="Backlog (past-window, unredacted)"
        value={String(kpis.unredactedPastWindowCount)}
        sublabel="created_at > 30d ago AND redacted_at IS NULL"
        accent={kpis.unredactedPastWindowCount > 0 ? 'negative' : 'positive'}
      />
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

// ---------------------------------------------------------------------------
// Filters section
// ---------------------------------------------------------------------------

function FiltersSection({ filters }: { filters: AuditLogOverviewFilters }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Filters</CardTitle>
        <CardDescription>
          Period + action_type prefix + actor + target_type + redacted-state. Combine for forensic
          drill-downs.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <QuickFilterChips />
        <form
          method="get"
          action="/admin/audit-log"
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
            <span className="text-xs text-muted-foreground">Redacted state</span>
            <select
              name="redactedFilter"
              defaultValue={filters.redactedFilter}
              className="border rounded px-2 py-1 bg-background"
            >
              {REDACTED_FILTER_VALUES.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 md:col-span-2">
            <span className="text-xs text-muted-foreground">
              action_type prefix (e.g. <code className="font-mono">admin.scheduler-cron</code>)
            </span>
            <input
              type="text"
              name="actionTypePrefix"
              defaultValue={filters.actionTypePrefix ?? ''}
              placeholder="prefix LIKE 'value%'"
              className="border rounded px-2 py-1 bg-background font-mono text-xs"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">actor_user_id (exact)</span>
            <input
              type="number"
              name="actorUserId"
              defaultValue={filters.actorUserId !== undefined ? String(filters.actorUserId) : ''}
              placeholder="e.g. 42"
              className="border rounded px-2 py-1 bg-background font-mono text-xs"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">target_type (exact)</span>
            <input
              type="text"
              name="targetType"
              defaultValue={filters.targetType ?? ''}
              placeholder="e.g. system, user, client"
              className="border rounded px-2 py-1 bg-background font-mono text-xs"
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
              href="/admin/audit-log"
              className="px-3 py-1.5 rounded border text-sm font-medium hover:bg-muted"
            >
              Reset
            </Link>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Rows list
// ---------------------------------------------------------------------------

function AuditLogList({
  rows,
  totalCount,
  filters,
  filtersToQuery,
}: {
  rows: AuditLogOverviewRow[];
  totalCount: number;
  filters: AuditLogOverviewFilters;
  filtersToQuery: (filters: AuditLogOverviewFilters, overrides?: Record<string, string>) => string;
}) {
  const startIdx = totalCount === 0 ? 0 : (filters.page - 1) * filters.pageSize + 1;
  const endIdx = Math.min(filters.page * filters.pageSize, totalCount);
  const totalPages = totalCount === 0 ? 1 : Math.ceil(totalCount / filters.pageSize);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Rows</CardTitle>
        <CardDescription>
          {totalCount === 0
            ? 'No audit_log rows match the current filters.'
            : `${startIdx}–${endIdx} of ${totalCount} (page ${filters.page} of ${totalPages})`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <Text className="text-sm text-muted-foreground">
            No rows in this period match the current filters.
          </Text>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="text-left text-muted-foreground border-b border-border">
                  <th className="py-2 pr-3">Created (UTC)</th>
                  <th className="py-2 pr-3">action_type</th>
                  <th className="py-2 pr-3">Actor</th>
                  <th className="py-2 pr-3">Target</th>
                  <th className="py-2 pr-3">State</th>
                  <th className="py-2 pr-3">Payload</th>
                  <th className="py-2 pr-3">Reason</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <AuditRow key={String(r.audit.id)} row={r} />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {totalPages > 1 && (
          <PaginationControls
            filters={filters}
            totalPages={totalPages}
            filtersToQuery={filtersToQuery}
          />
        )}
      </CardContent>
    </Card>
  );
}

function AuditRow({ row }: { row: AuditLogOverviewRow }) {
  const { audit, isRedacted, payloadPreview, auditReasonPreview } = row;
  return (
    <tr
      className={`border-b border-border last:border-b-0 align-top ${isRedacted ? 'bg-amber-50/30' : ''}`}
    >
      <td className="py-2 pr-3 font-mono text-muted-foreground whitespace-nowrap">
        {formatDateTime(audit.createdAt)}
      </td>
      <td className="py-2 pr-3 font-mono break-all">{audit.actionType}</td>
      <td className="py-2 pr-3 font-mono text-xs whitespace-nowrap">
        {audit.actorUserId !== null ? `user#${audit.actorUserId}` : '—'}
      </td>
      <td className="py-2 pr-3 font-mono text-xs whitespace-nowrap">
        {audit.targetType ?? '—'}
        {audit.targetId !== null ? `#${audit.targetId}` : ''}
      </td>
      <td className="py-2 pr-3">
        {isRedacted ? <RedactedBadge redactedAt={audit.redactedAt} /> : <UnredactedBadge />}
      </td>
      <td className="py-2 pr-3 font-mono break-all">{payloadPreview}</td>
      <td className="py-2 pr-3 break-words">{auditReasonPreview}</td>
    </tr>
  );
}

/**
 * Quick-filter chips for the busiest action_type prefixes.
 */
function QuickFilterChips() {
  const chips: Array<{ label: string; href: string }> = [
    {
      label: 'Cron tick',
      href: '/admin/audit-log?actionTypePrefix=cron.',
    },
    {
      label: 'Dead letters',
      href: '/admin/audit-log?actionTypePrefix=orchestrator.',
    },
    {
      label: 'User admin',
      href: '/admin/audit-log?actionTypePrefix=admin.user',
    },
    {
      label: 'Builder MCP',
      href: '/admin/audit-log?actionTypePrefix=builder_mcp.',
    },
  ];
  return (
    <div className="flex flex-wrap gap-2 mb-3 text-xs">
      <span className="text-muted-foreground self-center">Quick filters:</span>
      {chips.map((chip) => (
        <Link
          key={chip.label}
          href={chip.href}
          className="px-2 py-1 rounded bg-muted text-foreground hover:bg-muted/70 font-mono"
        >
          {chip.label}
        </Link>
      ))}
    </div>
  );
}

function RedactedBadge({ redactedAt }: { redactedAt: Date | null }) {
  return (
    <span
      className="inline-block px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-medium uppercase tracking-wide whitespace-nowrap"
      title={redactedAt ? `Redacted at ${redactedAt.toISOString()}` : 'Redacted'}
      data-testid="audit-redacted-badge"
    >
      redacted
    </span>
  );
}

function UnredactedBadge() {
  return (
    <span
      className="inline-block px-1.5 py-0.5 rounded bg-green-100 text-green-800 text-[10px] font-medium uppercase tracking-wide whitespace-nowrap"
      data-testid="audit-unredacted-badge"
    >
      live
    </span>
  );
}

function PaginationControls({
  filters,
  totalPages,
  filtersToQuery,
}: {
  filters: AuditLogOverviewFilters;
  totalPages: number;
  filtersToQuery: (filters: AuditLogOverviewFilters, overrides?: Record<string, string>) => string;
}) {
  const prevQuery = filtersToQuery(filters, { page: String(Math.max(1, filters.page - 1)) });
  const nextQuery = filtersToQuery(filters, {
    page: String(Math.min(totalPages, filters.page + 1)),
  });
  const prevHref = `/admin/audit-log${prevQuery ? `?${prevQuery}` : ''}`;
  const nextHref = `/admin/audit-log${nextQuery ? `?${nextQuery}` : ''}`;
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
