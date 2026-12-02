/**
 * /admin/security-events — browse the `security_events` ledger: sign-in
 * failures and lockouts, 2FA changes, rate-limit breaches and other
 * auth-path signals written by apps/web/lib/security-alerts.ts. High and
 * critical rows also go out as alert emails; this page is where the rest
 * can be reviewed.
 *
 * Auth: requireFounder (callback path keeps the filters). Read-only.
 */

import Link from 'next/link';
import type { ReactNode } from 'react';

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

import { requireFounder } from '@/lib/auth-helpers';
import { toYmd } from '@/lib/admin/_lib/search-param-helpers';
import {
  loadSecurityEvents,
  SECURITY_EVENT_SEVERITIES,
  SECURITY_EVENTS_PAGE_SIZE,
  type SecurityEventRow,
  type SecurityEventsFilters,
  type SecurityEventsResult,
} from '@/lib/admin/load-security-events';
import { parseSearchParams, securityEventsHref } from './_lib/parse-search-params';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function AdminSecurityEventsPage({ searchParams }: PageProps) {
  const filters = parseSearchParams(await searchParams);
  const founder = await requireFounder(securityEventsHref(filters));
  const result = await loadSecurityEvents(filters);

  return (
    <Container className="py-8">
      <Stack className="gap-2 mb-6">
        <Text className="text-sm text-muted-foreground">
          Admin · signed in as <span className="font-medium">{founder.email}</span>
        </Text>
        <Heading className="text-2xl font-semibold">Security events</Heading>
        <Text className="text-sm text-muted-foreground">
          Sign-in failures and lockouts, 2FA changes, rate-limit breaches and other auth signals.
          High and critical events are also emailed when they happen. Admin actions are in the{' '}
          <Link href="/admin/audit-log" className="underline">
            audit log
          </Link>
          .
        </Text>
      </Stack>

      <Stack className="gap-6">
        <SeverityCards result={result} />
        <FiltersCard filters={filters} />
        <EventsTable result={result} />
      </Stack>
    </Container>
  );
}

// ---------------------------------------------------------------------------
// KPI cards
// ---------------------------------------------------------------------------

const SEVERITY_TONE: Record<(typeof SECURITY_EVENT_SEVERITIES)[number], string> = {
  low: 'bg-slate-100 text-slate-800',
  medium: 'bg-amber-100 text-amber-800',
  high: 'bg-orange-100 text-orange-800',
  critical: 'bg-red-100 text-red-800',
};

function SeverityCards({ result }: { result: SecurityEventsResult }) {
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
      {SECURITY_EVENT_SEVERITIES.map((severity) => (
        <Card key={severity}>
          <CardContent className="pt-6">
            <div className="text-xs text-muted-foreground uppercase tracking-wide">{severity}</div>
            <div className="mt-1 text-2xl font-semibold">{result.bySeverity[severity]}</div>
            <div className="text-xs text-muted-foreground mt-1">in period</div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

function FiltersCard({ filters }: { filters: SecurityEventsFilters }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Filters</CardTitle>
        <CardDescription>Period, severity and event-type prefix (e.g. auth.2fa).</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          method="get"
          action="/admin/security-events"
          className="grid grid-cols-1 md:grid-cols-5 gap-3 text-sm"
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
            <span className="text-xs text-muted-foreground">Severity</span>
            <select
              name="severity"
              defaultValue={filters.severity}
              className="border rounded px-2 py-1 bg-background"
            >
              <option value="all">all</option>
              {SECURITY_EVENT_SEVERITIES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Event type starts with</span>
            <input
              type="text"
              name="eventType"
              defaultValue={filters.eventTypePrefix ?? ''}
              placeholder="auth."
              className="border rounded px-2 py-1 bg-background font-mono text-xs"
            />
          </label>
          <div className="md:col-span-5 flex gap-2">
            <button
              type="submit"
              className="px-3 py-1.5 rounded bg-primary text-primary-foreground text-sm font-medium hover:opacity-90"
            >
              Apply
            </button>
            <Link
              href="/admin/security-events"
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
// Events table + pagination
// ---------------------------------------------------------------------------

function EventsTable({ result }: { result: SecurityEventsResult }) {
  const { filters, totalCount, rows } = result;
  const totalPages = Math.max(1, Math.ceil(totalCount / SECURITY_EVENTS_PAGE_SIZE));

  return (
    <Card>
      <CardHeader>
        <CardTitle>Events</CardTitle>
        <CardDescription>
          {totalCount === 0
            ? 'No events match the current filters.'
            : `${totalCount} matching · page ${filters.page} of ${totalPages}`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="text-left text-muted-foreground border-b border-border">
                  <th className="py-2 pr-3">Occurred at (UTC)</th>
                  <th className="py-2 pr-3">Severity</th>
                  <th className="py-2 pr-3">Event type</th>
                  <th className="py-2 pr-3">User</th>
                  <th className="py-2 pr-3">Source IP</th>
                  <th className="py-2 pr-3">Payload</th>
                  <th className="py-2 pr-3">Alerted</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <EventRow key={row.event.id} row={row} />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {totalPages > 1 && (
          <div className="flex items-center justify-between mt-3 text-sm">
            <PageLink filters={filters} page={filters.page - 1} disabled={filters.page <= 1}>
              ← Previous
            </PageLink>
            <span className="text-muted-foreground">
              Page {filters.page} of {totalPages}
            </span>
            <PageLink
              filters={filters}
              page={filters.page + 1}
              disabled={filters.page >= totalPages}
            >
              Next →
            </PageLink>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function EventRow({ row }: { row: SecurityEventRow }) {
  const { event, payloadPreview } = row;
  return (
    <tr className="border-b border-border last:border-b-0 align-top">
      <td className="py-2 pr-3 font-mono text-muted-foreground whitespace-nowrap">
        {event.createdAt.toISOString().replace('T', ' ').slice(0, 19)}
      </td>
      <td className="py-2 pr-3">
        <span
          className={`inline-block px-2 py-0.5 rounded text-[10px] font-medium uppercase ${SEVERITY_TONE[event.severity]}`}
        >
          {event.severity}
        </span>
      </td>
      <td className="py-2 pr-3 font-mono">{event.eventType}</td>
      <td className="py-2 pr-3 font-mono">
        {event.actorUserId !== null ? (
          <Link href={`/admin/users/${event.actorUserId}`} className="underline">
            #{event.actorUserId}
          </Link>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </td>
      <td className="py-2 pr-3 font-mono">{event.sourceIp ?? '—'}</td>
      <td className="py-2 pr-3 font-mono break-all text-[10px]">{payloadPreview || '—'}</td>
      <td className="py-2 pr-3 font-mono text-muted-foreground whitespace-nowrap">
        {event.alertedAt ? event.alertedAt.toISOString().slice(0, 10) : '—'}
      </td>
    </tr>
  );
}

function PageLink({
  filters,
  page,
  disabled,
  children,
}: {
  filters: SecurityEventsFilters;
  page: number;
  disabled: boolean;
  children: ReactNode;
}) {
  if (disabled) {
    return (
      <span className="px-3 py-1.5 rounded border text-muted-foreground opacity-50">
        {children}
      </span>
    );
  }
  return (
    <Link
      href={securityEventsHref(filters, { page: String(page) })}
      className="px-3 py-1.5 rounded border hover:bg-muted"
    >
      {children}
    </Link>
  );
}
