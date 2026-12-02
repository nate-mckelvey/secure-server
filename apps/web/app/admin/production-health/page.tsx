/**
 * /admin/production-health — live health of the production substrates
 * (MySQL primary + Redis), each probed in parallel with a 2s per-source
 * timeout and an `unreachable` fallback, plus (founders only) the live
 * rate-limit counters.
 *
 * Auth: requireDataStreamAccess (founder / admin / builder); the callback
 * path keeps the rate-limit prefix filter.
 *
 * Auto-refresh: <meta http-equiv="refresh" content="30" /> — open on a side
 * monitor during deploys and incidents.
 *
 * Read-only. Substrate-specific mutations live elsewhere, e.g. /admin/queues
 * for BullMQ pause/resume.
 */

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

import { requireDataStreamAccess } from '@/lib/auth-helpers';
import { parsePrefixFilter, RateLimitSection } from './_components/rate-limit-section';
import {
  loadProductionHealth,
  type ProductionHealthOverview,
  type ProductionHealthSummary,
  type SubstrateProbeResult,
  type SubstrateStatus,
} from '@/lib/admin/load-production-health';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function AdminProductionHealthPage({ searchParams }: PageProps) {
  const sp = await searchParams;
  const prefixFilter = parsePrefixFilter(sp.prefix);
  const viewer = await requireDataStreamAccess(
    prefixFilter === 'all'
      ? '/admin/production-health'
      : `/admin/production-health?prefix=${encodeURIComponent(prefixFilter)}`
  );
  const overview = await loadProductionHealth();

  return (
    <Container className="py-8">
      <meta httpEquiv="refresh" content="30" />
      <Stack className="gap-2 mb-6">
        <Text className="text-sm text-muted-foreground">
          Admin · signed in as <span className="font-medium">{viewer.email}</span>
        </Text>
        <Heading className="text-2xl font-semibold">Production health</Heading>
        <Text className="text-sm text-muted-foreground">
          Current-moment health of MySQL (primary) and Redis (queues + rate limits). Each probe is
          bounded by a 2s timeout; an unreachable reading degrades the row but never blocks the page
          render. Auto-refreshes every 30s.
        </Text>
        <Text className="text-xs text-muted-foreground font-mono">
          Last read at {overview.loadedAt.toISOString()}
        </Text>
      </Stack>

      <Stack className="gap-6">
        <KpiSection summary={overview.summary} substrates={overview.substrates} />
        <PerSubstrateCards substrates={overview.substrates} />
        {viewer.role === 'founder' && (
          <section id="rate-limits">
            <RateLimitSection prefixFilter={prefixFilter} />
          </section>
        )}
      </Stack>
    </Container>
  );
}

// ---------------------------------------------------------------------------
// KPI section
// ---------------------------------------------------------------------------

function KpiSection({
  summary,
  substrates,
}: {
  summary: ProductionHealthSummary;
  substrates: ProductionHealthOverview['substrates'];
}) {
  const total = substrates.length;
  const ok = substrates.filter((s) => s.status === 'ok').length;
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      <OverallKpiCard summary={summary} />
      <KpiCard label="Substrates" value={String(total)} sublabel="probed in parallel" />
      <KpiCard
        label="Healthy"
        value={String(ok)}
        sublabel="status = ok"
        accent={ok === total ? 'positive' : 'neutral'}
      />
      <KpiCard
        label="Warnings"
        value={String(summary.warnings)}
        sublabel="non-critical substrate not ok"
        accent={summary.warnings > 0 ? 'negative' : 'positive'}
      />
    </div>
  );
}

function OverallKpiCard({ summary }: { summary: ProductionHealthSummary }) {
  const map: Record<
    ProductionHealthSummary['overallStatus'],
    { label: string; sublabel: string; accent: 'positive' | 'negative' | 'neutral' }
  > = {
    ok: { label: 'OK', sublabel: 'all substrates ok', accent: 'positive' },
    degraded: {
      label: 'DEGRADED',
      sublabel: 'at least one substrate not ok',
      accent: 'negative',
    },
    critical: {
      label: 'CRITICAL',
      sublabel: `${summary.criticalDown} critical substrate(s) unreachable`,
      accent: 'negative',
    },
  };
  const { label, sublabel, accent } = map[summary.overallStatus];
  return <KpiCard label="Overall" value={label} sublabel={sublabel} accent={accent} />;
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
// Per-substrate cards
// ---------------------------------------------------------------------------

function PerSubstrateCards({ substrates }: { substrates: SubstrateProbeResult[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Per-substrate</CardTitle>
        <CardDescription>
          Each substrate probed in parallel with a 2s per-source timeout. A critical substrate that
          is unreachable makes the overall status critical.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Stack className="gap-4">
          {substrates.map((s) => (
            <SubstrateCard key={s.slug} probe={s} />
          ))}
        </Stack>
      </CardContent>
    </Card>
  );
}

function SubstrateCard({ probe }: { probe: SubstrateProbeResult }) {
  const tint = substrateTint(probe.status);
  return (
    <div className={`border rounded p-4 ${tint}`}>
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-2">
          <span className="font-mono text-sm">{probe.slug}</span>
          <span className="text-sm">·</span>
          <span className="text-sm">{probe.label}</span>
          {probe.critical && (
            <span className="inline-block px-1.5 py-0.5 rounded bg-red-100 text-red-800 text-[10px] font-medium uppercase tracking-wide">
              critical
            </span>
          )}
        </div>
        <SubstrateStatusBadge status={probe.status} />
      </div>
      <div className="text-xs text-muted-foreground font-mono mb-2">
        latency: {probe.latencyMs !== null ? `${probe.latencyMs}ms` : '—'} · checked at{' '}
        {probe.checkedAt.toISOString()}
      </div>
      {probe.errorMessage && (
        <div className="text-xs text-red-700 font-mono mb-2 break-words">
          error: {probe.errorMessage}
        </div>
      )}
      {probe.details.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">probe detail</summary>
          <table className="w-full mt-2 text-xs">
            <tbody>
              {probe.details.map((d) => (
                <tr key={d.key} className="border-b last:border-0">
                  <td className="py-1 pr-3 font-mono text-muted-foreground whitespace-nowrap">
                    {d.key}
                  </td>
                  <td className="py-1 font-mono break-words">{d.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </div>
  );
}

function SubstrateStatusBadge({ status }: { status: SubstrateStatus }) {
  const map: Record<SubstrateStatus, { bg: string; fg: string; label: string }> = {
    ok: { bg: 'bg-green-100', fg: 'text-green-800', label: 'ok' },
    degraded: { bg: 'bg-amber-100', fg: 'text-amber-800', label: 'degraded' },
    unreachable: { bg: 'bg-red-100', fg: 'text-red-800', label: 'unreachable' },
  };
  const { bg, fg, label } = map[status];
  return (
    <span
      className={`inline-block px-1.5 py-0.5 rounded ${bg} ${fg} text-[10px] font-medium uppercase tracking-wide`}
    >
      {label}
    </span>
  );
}

function substrateTint(status: SubstrateStatus): string {
  if (status === 'unreachable') return 'bg-red-50/40';
  if (status === 'degraded') return 'bg-amber-50/40';
  return '';
}
