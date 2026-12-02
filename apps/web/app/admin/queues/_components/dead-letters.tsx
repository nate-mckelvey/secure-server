/**
 * apps/web/app/admin/queues/_components/dead-letters.tsx
 *
 * The dead-letters tab of /admin/queues: audit_log rows written when a
 * worker job exhausts its retries, filterable by period, queue kind and
 * idempotency key, with CSV/JSON export. Read-only.
 */

import Link from 'next/link';

import { Card, CardHeader, CardTitle, CardDescription, CardContent, Stack } from '@client/ui';

import {
  loadOrchestratorDlq,
  CASCADE_KINDS,
  type AdminPeriodPreset,
  type OrchestratorDlqFilters,
  type OrchestratorDlqKpis,
} from '@/lib/admin/load-orchestrator-dlq';
import { toYmd } from '@/lib/admin/_lib/search-param-helpers';
import { deadLettersQuery } from '../_lib/dead-letters-query';
import { DeadLetterList } from './dead-letter-list';
import { formatDate } from '@/lib/format/date';

export async function DeadLetters({ filters }: { filters: OrchestratorDlqFilters }) {
  const dlq = await loadOrchestratorDlq(filters);

  return (
    <Stack className="gap-6">
      <KpiSection kpis={dlq.kpis} filters={dlq.filters} />
      <FiltersSection filters={dlq.filters} />
      <DeadLetterList rows={dlq.rows} totalCount={dlq.totalCount} filters={dlq.filters} />
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// KPI section
// ---------------------------------------------------------------------------

function KpiSection({
  kpis,
  filters,
}: {
  kpis: OrchestratorDlqKpis;
  filters: OrchestratorDlqFilters;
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
          label="Total dead letters"
          value={String(kpis.totalDeadLetters)}
          sublabel="all queues in period"
          accent={kpis.totalDeadLetters > 0 ? 'negative' : 'positive'}
        />
        {CASCADE_KINDS.map((kind) => (
          <KpiCard
            key={kind}
            label={kind}
            value={String(kpis.byCascadeKind[kind])}
            sublabel="dead letters"
          />
        ))}
      </div>
      {kpis.byCascadeKind.unknown > 0 && (
        <Card>
          <CardContent className="pt-6">
            <div className="text-xs text-muted-foreground uppercase tracking-wide">Other kinds</div>
            <div className="mt-1 text-lg font-semibold text-amber-700">
              {kpis.byCascadeKind.unknown}
            </div>
            <div className="text-xs text-muted-foreground mt-1">
              Dead letters from a queue this worker no longer runs (or a malformed action type) —
              investigate via the raw audit log.
            </div>
          </CardContent>
        </Card>
      )}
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

function FiltersSection({ filters }: { filters: OrchestratorDlqFilters }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Filters</CardTitle>
        <CardDescription>Period + queue kind + idempotencyKey substring search.</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          method="get"
          action="/admin/queues"
          className="grid grid-cols-1 md:grid-cols-4 gap-3 text-sm"
        >
          <input type="hidden" name="tab" value="dead-letters" />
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
            <span className="text-xs text-muted-foreground">Queue kind</span>
            <select
              name="cascadeKind"
              defaultValue={filters.cascadeKind}
              className="border rounded px-2 py-1 bg-background"
            >
              <option value="all">all</option>
              {CASCADE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 md:col-span-2">
            <span className="text-xs text-muted-foreground">idempotencyKey substring</span>
            <input
              type="text"
              name="idempotencyKey"
              defaultValue={filters.idempotencyKeySearch ?? ''}
              placeholder="e.g. gdpr-erasure:1:"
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
              href="/admin/queues?tab=dead-letters"
              className="px-3 py-1.5 rounded border text-sm font-medium hover:bg-muted"
            >
              Reset
            </Link>
            <a
              href={`/api/admin/queues/dead-letters/export?${deadLettersQuery(filters, { format: 'csv' })}`}
              className="px-3 py-1.5 rounded border text-sm font-medium hover:bg-muted ml-auto"
            >
              Export CSV
            </a>
            <a
              href={`/api/admin/queues/dead-letters/export?${deadLettersQuery(filters, { format: 'json' })}`}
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
