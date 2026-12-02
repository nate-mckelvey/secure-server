/**
 * /admin/scheduler-crons — S133 admin observability surface (14th admin
 * observation; SECOND data point for the LIVE-STATE-OBSERVABILITY-SURFACE
 * pattern element codified at S131 → promotes N=1 → N=2; rule-of-three
 * watch now meaningful).
 *
 * Server component, founder-only. Per-cron view of the 7 active node-cron
 * schedules registered in apps/scheduler/crons.ts:
 *
 *   - schedule expression + IANA timezone
 *   - next-tick (UTC) computed from the cron expression via cron-parser
 *   - last-run-completed-at + outcome (derived from audit_log row action_type
 *     suffix) — every cron writes a `cron.<name>.completed` row
 *   - last 5 audit_log entries per cron (mini-feed in <details>) with
 *     payload preview truncated to 200 chars (KEY-MATERIAL-LOGGING-STYLE
 *     defense codified S106 + reinforced S130 + S131 + S132)
 *   - "no audit history" badge + hint pointing to pm2 logs for any cron
 *     registered without an audit action type
 *
 * Auth: requireDataStreamAccess('/admin/scheduler-crons') redirects unauth to /auth/signin (callback path
 * preserved) and returns notFound() for non-founders.
 *
 * Auto-refresh: <meta http-equiv="refresh" content="60" /> keeps the
 * snapshot fresh without client JS. Slower than the S131 sibling (30s)
 * because cron ticks fire on minute boundaries — 30s would be overkill.
 *
 * Companion: drill into /admin/audit-log for forever-historical history.
 *
 * Pure observability — ZERO Server Actions. Per Q2 sign-off at S133:
 * trigger-now mutation surface deferred to S134+ if ops surfaces concrete
 * pain that the read-only view doesn't address.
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

import { requireDataStreamAccess } from '@/lib/auth-helpers';
import {
  loadSchedulerCronState,
  type SchedulerCronHealth,
  type SchedulerCronRow,
  type SchedulerCronState,
} from '@/lib/admin/load-scheduler-cron-state';
import { TriggerCronModal } from './_components/trigger-cron-modal';

export const dynamic = 'force-dynamic';

export default async function AdminSchedulerCronsPage() {
  const founder = await requireDataStreamAccess('/admin/scheduler-crons');
  const state = await loadSchedulerCronState();

  return (
    <Container className="py-8">
      <meta httpEquiv="refresh" content="60" />
      <Stack className="gap-2 mb-6">
        <Text className="text-sm text-muted-foreground">
          Admin · signed in as <span className="font-medium">{founder.email}</span>
        </Text>
        <Heading className="text-2xl font-semibold">Scheduler crons</Heading>
        <Text className="text-sm text-muted-foreground">
          Per-cron schedule + next-tick + last-run + recent audit history across the active
          node-cron schedules registered in{' '}
          <code className="font-mono">apps/scheduler/crons.ts</code>. Companion to{' '}
          <Link href="/admin/audit-log" className="underline">
            /admin/audit-log
          </Link>{' '}
          for forever- historical browsing. Auto-refreshes every 60s.
        </Text>
        <Text className="text-xs text-muted-foreground font-mono">
          Last read at {state.lastReadAt.toISOString()}
        </Text>
      </Stack>

      <Stack className="gap-6">
        <KpiSection rows={state.rows} />
        <PerCronTable state={state} />
        <PerCronMiniFeeds rows={state.rows} />
      </Stack>
    </Container>
  );
}

// ---------------------------------------------------------------------------
// KPI section
// ---------------------------------------------------------------------------

function KpiSection({ rows }: { rows: SchedulerCronRow[] }) {
  const totals = rows.reduce(
    (acc, r) => {
      acc.total += 1;
      acc[r.health] = (acc[r.health] ?? 0) + 1;
      return acc;
    },
    {
      total: 0,
      paused: 0,
      ok: 0,
      stale: 0,
      failed: 0,
      no_audit_wired: 0,
      never_run: 0,
      unreachable: 0,
    } as Record<'total' | SchedulerCronHealth, number>
  );

  const degraded = totals.stale + totals.failed + totals.unreachable;

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
      <KpiCard label="Crons" value={String(totals.total)} sublabel="active schedules" />
      <KpiCard
        label="Healthy"
        value={String(totals.ok)}
        sublabel="fresh + last outcome ok"
        accent="positive"
      />
      <KpiCard
        label="Degraded"
        value={String(degraded)}
        sublabel="stale OR failed OR unreachable"
        accent={degraded > 0 ? 'negative' : 'positive'}
      />
      <KpiCard
        label="Never run"
        value={String(totals.never_run)}
        sublabel="wired but no audit rows yet"
      />
      <KpiCard
        label="No audit wired"
        value={String(totals.no_audit_wired)}
        sublabel="emits log lines only"
      />
    </div>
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
// Per-cron table
// ---------------------------------------------------------------------------

function PerCronTable({ state }: { state: SchedulerCronState }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Per-cron state</CardTitle>
        <CardDescription>
          Schedule expressions interpreted in the cron&apos;s configured timezone (all
          America/New_York at S133). Next-tick is computed from the schedule expression via
          cron-parser. Last-run + outcome come from <code className="font-mono">audit_log</code>{' '}
          rows matching <code className="font-mono">cron.&lt;name&gt;.%</code> action types.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b">
              <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground">
                <th className="py-2 pr-4">Cron</th>
                <th className="py-2 pr-4">Schedule</th>
                <th className="py-2 pr-4">Next tick (UTC)</th>
                <th className="py-2 pr-4">Last run (UTC)</th>
                <th className="py-2 pr-4">Outcome</th>
                <th className="py-2 pr-4">Health</th>
                <th className="py-2 pr-4">Audit log</th>
                <th className="py-2 pr-4">Blast</th>
                <th className="py-2 pr-4">Trigger now</th>
              </tr>
            </thead>
            <tbody>
              {state.rows.map((r) => (
                <CronRow key={r.meta.name} row={r} />
              ))}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}

function CronRow({ row }: { row: SchedulerCronRow }) {
  const tint = healthTint(row.health);
  const lastRunCell =
    row.audit.kind === 'has_history' ? (
      <span className="font-mono">{row.audit.lastRow.createdAt.toISOString()}</span>
    ) : (
      <span className="text-muted-foreground">—</span>
    );
  const outcomeCell =
    row.audit.kind === 'has_history' ? (
      <OutcomeBadge outcome={row.audit.lastRow.outcome} />
    ) : (
      <span className="text-muted-foreground">—</span>
    );
  const auditLink = row.meta.auditActionType
    ? `/admin/audit-log?actionType=${encodeURIComponent(row.meta.auditActionType)}`
    : null;

  return (
    <tr className={`border-b ${tint}`}>
      <td className="py-2 pr-4 font-mono text-xs">{row.meta.name}</td>
      <td className="py-2 pr-4 font-mono text-xs">
        {row.meta.schedule}
        {row.override && (
          <span
            className="ml-1 text-[10px] text-amber-700"
            title={`Overridden (code: ${row.codeSchedule}) — ${row.override.reason}`}
          >
            override
          </span>
        )}
      </td>
      <td className="py-2 pr-4 font-mono text-xs whitespace-nowrap">
        {row.nextTickUtc ? (
          row.nextTickUtc.toISOString()
        ) : row.enabled ? (
          <span className="text-red-700">parse error</span>
        ) : (
          <span className="text-muted-foreground">paused</span>
        )}
      </td>
      <td className="py-2 pr-4 text-xs">{lastRunCell}</td>
      <td className="py-2 pr-4 text-xs">{outcomeCell}</td>
      <td className="py-2 pr-4 text-xs">
        <HealthBadge health={row.health} />
      </td>
      <td className="py-2 pr-4 text-xs">
        {auditLink ? (
          <Link href={auditLink} className="underline">
            history
          </Link>
        ) : (
          <span className="text-muted-foreground">not wired</span>
        )}
      </td>
      <td className="py-2 pr-4 text-xs">
        <BlastBadge blastRadius={row.meta.triggerNowBlastRadius} />
      </td>
      <td className="py-2 pr-4 text-xs">
        <TriggerCronModal
          cronName={row.meta.name}
          blastRadius={row.meta.triggerNowBlastRadius}
          scheduleHint={`${row.meta.schedule} ${row.meta.timezone}`}
        />
      </td>
    </tr>
  );
}

function BlastBadge({
  blastRadius,
}: {
  blastRadius: SchedulerCronRow['meta']['triggerNowBlastRadius'];
}) {
  const map: Record<typeof blastRadius, { bg: string; fg: string; label: string }> = {
    none: { bg: 'bg-blue-100', fg: 'text-blue-800', label: 'none' },
    low: { bg: 'bg-amber-100', fg: 'text-amber-800', label: 'low' },
    high: { bg: 'bg-red-100', fg: 'text-red-800', label: 'high' },
  };
  const { bg, fg, label } = map[blastRadius];
  return (
    <span
      className={`inline-block px-1.5 py-0.5 rounded ${bg} ${fg} text-[10px] font-medium uppercase tracking-wide`}
    >
      {label}
    </span>
  );
}

function OutcomeBadge({ outcome }: { outcome: 'ok' | 'failed' | 'unknown' }) {
  if (outcome === 'ok') {
    return (
      <span className="inline-block px-1.5 py-0.5 rounded bg-green-100 text-green-800 text-[10px] font-medium uppercase tracking-wide">
        ok
      </span>
    );
  }
  if (outcome === 'failed') {
    return (
      <span className="inline-block px-1.5 py-0.5 rounded bg-red-100 text-red-800 text-[10px] font-medium uppercase tracking-wide">
        failed
      </span>
    );
  }
  return (
    <span className="inline-block px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-medium uppercase tracking-wide">
      unknown
    </span>
  );
}

function HealthBadge({ health }: { health: SchedulerCronHealth }) {
  const map: Record<SchedulerCronHealth, { bg: string; fg: string; label: string }> = {
    paused: { bg: 'bg-slate-200', fg: 'text-slate-800', label: 'paused' },
    ok: { bg: 'bg-green-100', fg: 'text-green-800', label: 'ok' },
    stale: { bg: 'bg-amber-100', fg: 'text-amber-800', label: 'stale' },
    failed: { bg: 'bg-red-100', fg: 'text-red-800', label: 'failed' },
    no_audit_wired: { bg: 'bg-gray-100', fg: 'text-gray-700', label: 'no audit' },
    never_run: { bg: 'bg-amber-100', fg: 'text-amber-800', label: 'never run' },
    unreachable: { bg: 'bg-red-100', fg: 'text-red-800', label: 'unreachable' },
  };
  const { bg, fg, label } = map[health];
  return (
    <span
      className={`inline-block px-1.5 py-0.5 rounded ${bg} ${fg} text-[10px] font-medium uppercase tracking-wide`}
    >
      {label}
    </span>
  );
}

function healthTint(health: SchedulerCronHealth): string {
  if (health === 'failed' || health === 'unreachable') return 'bg-red-50/40';
  if (health === 'stale' || health === 'never_run') return 'bg-amber-50/40';
  return '';
}

// ---------------------------------------------------------------------------
// Per-cron mini-feeds — last N audit rows, collapsed by default
// ---------------------------------------------------------------------------

function PerCronMiniFeeds({ rows }: { rows: SchedulerCronRow[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Per-cron audit history</CardTitle>
        <CardDescription>
          Up to 5 most-recent <code className="font-mono">audit_log</code> rows per cron. Payloads
          truncated to 200 chars (defense against accidental secret echo). Crons not yet wired to
          write completion rows are shown for transparency — inspect{' '}
          <code className="font-mono">pm2 logs client-scheduler</code> for their tick activity.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Stack className="gap-4">
          {rows.map((r) => (
            <CronMiniFeed key={r.meta.name} row={r} />
          ))}
        </Stack>
      </CardContent>
    </Card>
  );
}

function CronMiniFeed({ row }: { row: SchedulerCronRow }) {
  return (
    <details className="border rounded">
      <summary className="cursor-pointer px-3 py-2 text-sm font-mono flex items-center justify-between gap-2">
        <span>{row.meta.name}</span>
        <span className="flex items-center gap-2">
          <HealthBadge health={row.health} />
          <span className="text-xs text-muted-foreground">{summaryHint(row)}</span>
        </span>
      </summary>
      <div className="px-3 py-2 border-t">
        <Text className="text-xs text-muted-foreground mb-2">{row.meta.description}</Text>
        <MiniFeedBody row={row} />
      </div>
    </details>
  );
}

function summaryHint(row: SchedulerCronRow): string {
  if (row.audit.kind === 'no_audit_log_wired') return 'logs only';
  if (row.audit.kind === 'unreachable') return 'audit read failed';
  if (row.audit.kind === 'never_run') return 'no audit rows yet';
  return `${row.audit.miniFeed.length} recent`;
}

function MiniFeedBody({ row }: { row: SchedulerCronRow }) {
  if (row.audit.kind === 'no_audit_log_wired') {
    return (
      <Text className="text-xs text-muted-foreground">
        This cron does not write a <code className="font-mono">cron.&lt;name&gt;.completed</code>{' '}
        audit row per tick. To inspect activity, SSH the scheduler droplet and run{' '}
        <code className="font-mono">pm2 logs client-scheduler | grep {row.meta.name}</code>.
      </Text>
    );
  }
  if (row.audit.kind === 'unreachable') {
    return (
      <Text className="text-xs text-red-700">
        Audit read failed: <code className="font-mono">{row.audit.error}</code>
      </Text>
    );
  }
  if (row.audit.kind === 'never_run') {
    return (
      <Text className="text-xs text-amber-700">
        No <code className="font-mono">{row.meta.auditActionType}</code> rows have been written yet
        — the handler is wired but has either not ticked since wiring OR ran early without
        completing.
      </Text>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead className="border-b">
          <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground">
            <th className="py-1 pr-3">When (UTC)</th>
            <th className="py-1 pr-3">action_type</th>
            <th className="py-1 pr-3">Outcome</th>
            <th className="py-1 pr-3">Payload (truncated)</th>
          </tr>
        </thead>
        <tbody>
          {row.audit.miniFeed.map((e) => (
            <tr key={e.id} className="border-b align-top">
              <td className="py-1 pr-3 font-mono whitespace-nowrap">{e.createdAt.toISOString()}</td>
              <td className="py-1 pr-3 font-mono break-all">{e.actionType}</td>
              <td className="py-1 pr-3">
                <OutcomeBadge outcome={e.outcome} />
              </td>
              <td className="py-1 pr-3 font-mono break-words">{e.payloadPreview || '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
