/**
 * apps/web/app/admin/production-health/_components/rate-limit-section.tsx
 *
 * The rate-limit section of /admin/production-health: live Redis-side
 * counters for every per-user and per-IP limiter, filterable by prefix.
 * Read-only — reset a counter with `redis-cli DEL <key>`.
 *
 * Keys carry user ids and (truncated) client IPs, so the page renders this
 * section for founders only.
 */

import Link from 'next/link';

import { Card, CardHeader, CardTitle, CardDescription, CardContent, Stack, Text } from '@client/ui';

import {
  RATE_LIMIT_KEY_PREFIXES,
  loadRateLimitState,
  type RateLimitKeyPrefix,
  type RateLimitStateResult,
} from '@/lib/admin/load-rate-limit-state';

export async function RateLimitSection({
  prefixFilter,
}: {
  prefixFilter: RateLimitKeyPrefix | 'all';
}) {
  const state = await loadRateLimitState({ prefixFilter });

  return (
    <Stack className="gap-4">
      <div>
        <h2 className="text-lg font-semibold">Rate limits</h2>
        <Text className="text-sm text-muted-foreground">
          Live Redis counters for the per-user and per-IP limiters. Reset a counter with{' '}
          <code>redis-cli DEL &lt;key&gt;</code>.
        </Text>
      </div>
      <StatusBanner state={state} />
      <KpiSection state={state} />
      <FilterSection prefixFilter={prefixFilter} />
      <KeysTable state={state} />
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// Search param parsing
// ---------------------------------------------------------------------------

export function parsePrefixFilter(raw: string | string[] | undefined): RateLimitKeyPrefix | 'all' {
  if (typeof raw !== 'string') return 'all';
  if (raw === 'all') return 'all';
  return (RATE_LIMIT_KEY_PREFIXES as readonly string[]).includes(raw)
    ? (raw as RateLimitKeyPrefix)
    : 'all';
}

// ---------------------------------------------------------------------------
// Status banner
// ---------------------------------------------------------------------------

function StatusBanner({ state }: { state: RateLimitStateResult }) {
  if (state.status === 'ok') return null;

  const variantClass =
    state.status === 'scan_truncated'
      ? 'border-amber-500/30 bg-amber-50 text-amber-900'
      : 'border-destructive/30 bg-destructive/5 text-destructive';

  const title =
    state.status === 'redis_unconfigured'
      ? 'Redis is not configured in this environment'
      : state.status === 'redis_unreachable'
        ? 'Redis is unreachable'
        : 'SCAN truncated';

  return (
    <Card>
      <CardContent className="pt-6">
        <div className={`rounded-md border px-3 py-2 text-sm ${variantClass}`}>
          <div className="font-medium">{title}</div>
          {state.message ? <div className="mt-1 text-xs opacity-80">{state.message}</div> : null}
        </div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// KPIs — per-prefix bucket counts + scan stats
// ---------------------------------------------------------------------------

function KpiSection({ state }: { state: RateLimitStateResult }) {
  const buckets: Record<string, { count: number; maxValue: number }> = {};
  for (const prefix of RATE_LIMIT_KEY_PREFIXES) {
    buckets[prefix] = { count: 0, maxValue: 0 };
  }
  for (const row of state.rows) {
    const bucket = buckets[row.prefix];
    if (!bucket) continue;
    bucket.count += 1;
    const n = Number(row.value);
    if (Number.isFinite(n) && n > bucket.maxValue) bucket.maxValue = n;
  }

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
      <KpiCard
        label="Active keys"
        value={String(state.rows.length)}
        sublabel="across all prefixes"
      />
      <KpiCard
        label="SCAN iterations"
        value={String(state.scanIterations)}
        sublabel="Redis SCAN round-trips"
      />
      {Object.entries(buckets)
        .filter(([, b]) => b.count > 0)
        .map(([prefix, bucket]) => (
          <KpiCard
            key={prefix}
            label={prefix.replace(/:rate:$/, '')}
            value={String(bucket.count)}
            sublabel={`max counter: ${bucket.maxValue}`}
          />
        ))}
    </div>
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

// ---------------------------------------------------------------------------
// Filter section
// ---------------------------------------------------------------------------

function FilterSection({ prefixFilter }: { prefixFilter: RateLimitKeyPrefix | 'all' }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Filter</CardTitle>
        <CardDescription>Narrow by rate-limit prefix to reduce SCAN cost.</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          method="get"
          action="/admin/production-health#rate-limits"
          className="flex gap-2 text-sm"
        >
          <label className="flex flex-col gap-1 flex-1">
            <span className="text-xs text-muted-foreground">Prefix</span>
            <select
              name="prefix"
              defaultValue={prefixFilter}
              className="border rounded px-2 py-1 bg-background"
            >
              <option value="all">all (default)</option>
              {RATE_LIMIT_KEY_PREFIXES.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
          <div className="flex items-end gap-2">
            <button
              type="submit"
              className="px-3 py-1.5 rounded bg-primary text-primary-foreground text-sm font-medium hover:opacity-90"
            >
              Apply
            </button>
            <Link
              href="/admin/production-health#rate-limits"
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
// Keys table
// ---------------------------------------------------------------------------

function KeysTable({ state }: { state: RateLimitStateResult }) {
  if (state.rows.length === 0) {
    return (
      <Card>
        <CardContent className="pt-6">
          <Text variant="muted">No active rate-limit keys for the current filter.</Text>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Keys ({state.rows.length})</CardTitle>
        <CardDescription>Sorted by prefix, then by key.</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b">
                <th className="text-left px-2 py-1 text-xs uppercase text-muted-foreground">
                  Prefix
                </th>
                <th className="text-left px-2 py-1 text-xs uppercase text-muted-foreground">Key</th>
                <th className="text-right px-2 py-1 text-xs uppercase text-muted-foreground">
                  Count
                </th>
                <th className="text-right px-2 py-1 text-xs uppercase text-muted-foreground">
                  TTL (sec)
                </th>
              </tr>
            </thead>
            <tbody>
              {state.rows.map((row) => (
                <tr key={row.key} className="border-b hover:bg-muted/30">
                  <td className="px-2 py-1 font-mono text-xs">{row.prefix}</td>
                  <td className="px-2 py-1 font-mono text-xs break-all">
                    {row.key.slice(row.prefix.length)}
                  </td>
                  <td className="px-2 py-1 text-right font-mono">{row.value}</td>
                  <td className="px-2 py-1 text-right font-mono text-xs">
                    {row.ttlSeconds < 0 ? '—' : row.ttlSeconds}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}
