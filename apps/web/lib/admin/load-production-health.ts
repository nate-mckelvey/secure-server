/**
 * apps/web/lib/admin/load-production-health.ts
 *
 * S140 Path BQ — Server-side loader for the /admin/production-health admin
 * observability surface (15th admin observability surface; THIRD data point
 * for the LIVE-STATE-OBSERVABILITY-SURFACE pattern element codified at S131
 * → promotes N=2 → N=3; rule-of-three CONFIRMED for substrate-spanning
 * rollups).
 *
 * Distinct from S131 (Redis only) + S133 (config + audit_log only) — this
 * surface probes the chassis substrates in parallel (MySQL + Redis) and
 * exercises the per-source 2s timeout + per-source "unreachable" fallback
 * marker.
 *
 * Pattern elements inherited verbatim from S131/S133:
 *
 *   (1) <meta httpEquiv="refresh" content="30" />     — codified in the page
 *   (2) Per-source 2s timeout (PER_SUBSTRATE_TIMEOUT_MS)
 *   (3) Per-source try/catch with `unreachable` fallback marker
 *   (4) Per-request fresh substrate connection — IORedis closed in finally;
 *       no module-level singletons leak across requests for the Redis probe.
 *       The DB probe uses the existing per-request pool checkout via the
 *       Drizzle proxy (adminScopedQuery wrapper).
 *   (5) KEY-MATERIAL-LOGGING-STYLE defense — error messages truncated; NO
 *       secret-key prefixes, no domain names beyond what the substrate's
 *       config already exposes.
 *
 * Pure observability — ZERO Server Actions (substrate health is a read-only
 * concept; mutations would be substrate-specific and live at the existing
 * sibling surfaces, e.g. /admin/queues for Redis-side actions).
 *
 * @see apps/web/app/admin/production-health/page.tsx (consumer)
 * @see packages/shared/src/production-health-substrates.ts (registry)
 * @see apps/web/lib/admin/load-bullmq-queue-state.ts (S131 sibling pattern)
 * @see apps/web/lib/admin/load-scheduler-cron-state.ts (S133 sibling pattern)
 */

import IORedis, { type Redis } from 'ioredis';

import { db, sql } from '@client/db';
import {
  PRODUCTION_HEALTH_SUBSTRATES,
  type ProductionHealthSubstrateSlug,
  type ProductionHealthSubstrateMeta,
} from '@client/shared';

/**
 * Per-substrate timeout in ms. Mirrors the S131 PER_QUEUE_TIMEOUT_MS naming
 * + value. A timed-out probe degrades to an `unreachable` marker rather
 * than blocking the whole page render. Codified at S131 / S133 / S140.
 */
export const PER_SUBSTRATE_TIMEOUT_MS = 2_000;

/**
 * Max chars retained from per-probe error messages. KEY-MATERIAL-LOGGING-
 * STYLE defense (S106 + reinforced S130 + S131 + S132 + S133 + S140):
 * substrate SDK error paths may serialize request context that could
 * accidentally embed a fragment of a credential in the message body.
 * Defensive truncation at the loader is the minimum-viable hygiene.
 */
export const ERROR_MESSAGE_TRUNCATE_CHARS = 200;

export type SubstrateStatus = 'ok' | 'degraded' | 'unreachable';

export interface SubstrateDetailKv {
  /** Short display key (e.g. "charges_enabled", "verified_domains"). */
  key: string;
  /** Stringified value — already truncated / sanitized at the loader. */
  value: string;
}

export interface SubstrateProbeResult {
  slug: ProductionHealthSubstrateSlug;
  label: string;
  /** Whether an `unreachable` reading degrades the overall page status. */
  critical: boolean;
  status: SubstrateStatus;
  /**
   * Round-trip latency in ms. NEVER null on a successful probe; null when
   * the probe was unreachable (no round-trip completed).
   */
  latencyMs: number | null;
  /** Timestamp this individual probe completed (or timed out). */
  checkedAt: Date;
  /** Truncated error message when status !== 'ok'. Empty string otherwise. */
  errorMessage: string;
  /**
   * Per-substrate detail rows rendered inside a <details> panel. Each value
   * is already-stringified + bounded to the truncate cap. NEVER contains
   * secret material — Stripe account id is fine (publicly visible); the
   * email + business_name are forwarded so admins can confirm they are
   * looking at the right Stripe account.
   */
  details: SubstrateDetailKv[];
}

export interface ProductionHealthOverview {
  /** UTC timestamp the loader started. */
  loadedAt: Date;
  /** Per-substrate probe results, in registry order. */
  substrates: SubstrateProbeResult[];
  /**
   * Rollup summary computed via `summarizeHealth(substrates)`. Pure exported
   * function so the page-side KPI renderer can stay declarative.
   */
  summary: ProductionHealthSummary;
}

export interface ProductionHealthSummary {
  /**
   * Page-level overall status:
   *   - 'ok'         — every substrate ok
   *   - 'degraded'   — at least one critical substrate not ok OR a non-critical
   *                    substrate unreachable
   *   - 'critical'   — at least one critical substrate unreachable
   */
  overallStatus: 'ok' | 'degraded' | 'critical';
  /** Count of critical substrates with status === 'unreachable'. */
  criticalDown: number;
  /** Count of non-critical substrates with status === 'unreachable' / 'degraded'. */
  warnings: number;
}

export interface LoadProductionHealthOpts {
  /** Override REDIS_URL (for integration tests using REDIS_URL_TEST). */
  redisUrl?: string;
  /** Override the per-substrate timeout (for tests). */
  timeoutPerSubstrateMs?: number;
  /** Override "now" for deterministic checkedAt (for tests). */
  now?: Date;
  /**
   * Optional substrate filter — override the canonical registry (for tests
   * that exercise per-substrate paths in isolation).
   */
  substrates?: readonly ProductionHealthSubstrateMeta[];
}

// ---------------------------------------------------------------------------
// Pure exports — direct unit tested
// ---------------------------------------------------------------------------

/**
 * Map a per-substrate status to a stable display badge string. Pure function
 * so the page can render badges declaratively.
 */
export function formatHealthBadge(status: SubstrateStatus): 'ok' | 'degraded' | 'unreachable' {
  if (status === 'ok') return 'ok';
  if (status === 'unreachable') return 'unreachable';
  return 'degraded';
}

/**
 * Rollup the per-substrate probe results into the page-level summary.
 *
 * Decision rules:
 *   - Any critical substrate `unreachable` → overall = 'critical'
 *   - Else any critical substrate `degraded` → overall = 'degraded'
 *   - Else any non-critical substrate not-ok → overall = 'degraded'
 *   - Else → overall = 'ok'
 */
export function summarizeHealth(
  substrates: readonly SubstrateProbeResult[]
): ProductionHealthSummary {
  let criticalDown = 0;
  let criticalDegraded = 0;
  let warnings = 0;
  for (const s of substrates) {
    if (s.critical) {
      if (s.status === 'unreachable') criticalDown += 1;
      else if (s.status === 'degraded') criticalDegraded += 1;
    } else if (s.status !== 'ok') {
      warnings += 1;
    }
  }
  let overallStatus: ProductionHealthSummary['overallStatus'];
  if (criticalDown > 0) overallStatus = 'critical';
  else if (criticalDegraded > 0 || warnings > 0) overallStatus = 'degraded';
  else overallStatus = 'ok';
  return { overallStatus, criticalDown, warnings };
}

/**
 * Truncate a probe error message + append a marker. KEY-MATERIAL-LOGGING-
 * STYLE defense — bounded length keeps the page lean + any accidentally-
 * embedded secret fragment is at least bounded in display.
 */
export function truncateErrorMessage(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const s = String(raw);
  if (s.length <= ERROR_MESSAGE_TRUNCATE_CHARS) return s;
  return `${s.slice(0, ERROR_MESSAGE_TRUNCATE_CHARS)}… (truncated)`;
}

// ---------------------------------------------------------------------------
// Internal — per-substrate probe
// ---------------------------------------------------------------------------

/**
 * Wrap a promise with a per-substrate timeout. Resolves with the result on
 * success or an `{ kind: 'timeout' | 'error', message }` marker on failure.
 * Never throws. Mirrors the S131 withQueueTimeout shape.
 */
async function withSubstrateTimeout<T>(
  p: Promise<T>,
  timeoutMs: number
): Promise<{ kind: 'ok'; value: T } | { kind: 'timeout' | 'error'; message: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutP = new Promise<{ kind: 'timeout'; message: string }>((resolve) => {
      timer = setTimeout(
        () => resolve({ kind: 'timeout', message: `probe timed out after ${timeoutMs}ms` }),
        timeoutMs
      );
    });
    const winner = await Promise.race([
      p.then<{ kind: 'ok'; value: T }>((value) => ({ kind: 'ok', value })),
      timeoutP,
    ]);
    return winner;
  } catch (err) {
    return {
      kind: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface ProbeContext {
  meta: ProductionHealthSubstrateMeta;
  redisUrl: string | undefined;
  timeoutMs: number;
  now: Date;
}

async function probeDb(ctx: ProbeContext): Promise<SubstrateProbeResult> {
  const startedAt = Date.now();
  const result = await withSubstrateTimeout(db.execute(sql`SELECT 1 AS v`), ctx.timeoutMs);
  const latencyMs = Date.now() - startedAt;
  const baseResult = {
    slug: ctx.meta.slug,
    label: ctx.meta.label,
    critical: ctx.meta.critical,
    checkedAt: ctx.now,
  };
  if (result.kind !== 'ok') {
    return {
      ...baseResult,
      status: 'unreachable',
      latencyMs: null,
      errorMessage: truncateErrorMessage(result.message),
      details: [],
    };
  }
  return {
    ...baseResult,
    status: 'ok',
    latencyMs,
    errorMessage: '',
    details: [{ key: 'probe', value: 'SELECT 1 round-trip ok' }],
  };
}

async function probeRedis(ctx: ProbeContext): Promise<SubstrateProbeResult> {
  const baseResult = {
    slug: ctx.meta.slug,
    label: ctx.meta.label,
    critical: ctx.meta.critical,
    checkedAt: ctx.now,
  };
  if (!ctx.redisUrl) {
    return {
      ...baseResult,
      status: 'unreachable',
      latencyMs: null,
      errorMessage: 'REDIS_URL is not set (worker dormant / staging unprovisioned)',
      details: [],
    };
  }
  let connection: Redis | null = null;
  try {
    const startedAt = Date.now();
    // Probe-specific connection settings (DIFFER from the BullMQ producer
    // singleton in @client/shared/queue.ts):
    //
    //   retryStrategy: () => null     — never retry; we want fail-fast
    //   maxRetriesPerRequest: 1       — fail commands fast on disconnect
    //   connectTimeout: ctx.timeoutMs — TCP connect bounded by the per-source
    //                                    timeout so a bogus host can't tarpit
    //                                    the probe
    //
    // enableOfflineQueue stays true (default) so the ping() can queue while
    // the connection is establishing — without it ping fires before 'ready'
    // and rejects even against a healthy Redis. The combo (queue commands
    // briefly + never retry) gives a clean "connect succeeds → ping runs →
    // probe ok" / "connect fails → queued ping rejects → probe unreachable"
    // pattern bounded by connectTimeout + the per-substrate timeout.
    //
    // Without these overrides IORedis defaults to indefinite retry, which
    // means `connection.quit()` in the finally block can block waiting for
    // a never-ready connection (codified S140 inline). The retry-disabled
    // shape is correct for a short-lived probe; the BullMQ producer needs
    // the retry behavior because its connections are long-lived.
    connection = new IORedis(ctx.redisUrl, {
      lazyConnect: false,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
      connectTimeout: ctx.timeoutMs,
    });
    // IORedis emits 'error' events for connection failures. Without an
    // explicit listener Node's default emits "Unhandled error event:
    // ECONNREFUSED ..." per retry attempt (noisy in test logs) and can
    // surface as unhandled rejections. The probe's actual error path is
    // the ping() rejection — we just swallow the error events here.
    connection.on('error', () => {
      /* best-effort; the ping() rejection is the canonical error path */
    });
    const result = await withSubstrateTimeout(connection.ping(), ctx.timeoutMs);
    const latencyMs = Date.now() - startedAt;
    if (result.kind !== 'ok') {
      return {
        ...baseResult,
        status: 'unreachable',
        latencyMs: null,
        errorMessage: truncateErrorMessage(result.message),
        details: [],
      };
    }
    return {
      ...baseResult,
      status: 'ok',
      latencyMs,
      errorMessage: '',
      details: [{ key: 'probe', value: `PING → ${String(result.value).toUpperCase()}` }],
    };
  } catch (err) {
    return {
      ...baseResult,
      status: 'unreachable',
      latencyMs: null,
      errorMessage: truncateErrorMessage(err instanceof Error ? err.message : String(err)),
      details: [],
    };
  } finally {
    if (connection) {
      try {
        // disconnect() drops the TCP socket synchronously; safer than
        // quit() (which awaits a Redis QUIT ACK and can block on a never-
        // ready connection). Codified S140 inline.
        connection.disconnect();
      } catch {
        // best-effort
      }
    }
  }
}

async function probeOne(ctx: ProbeContext): Promise<SubstrateProbeResult> {
  switch (ctx.meta.slug) {
    case 'db':
      return probeDb(ctx);
    case 'redis':
      return probeRedis(ctx);
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Probe every substrate in PRODUCTION_HEALTH_SUBSTRATES in parallel. Per-
 * substrate timeouts + per-substrate `unreachable` fallback keep the page
 * resilient under substrate hiccups.
 *
 * MUST be invoked from a Server Component / route handler — the Redis probe
 * reads `process.env.REDIS_URL` (or the explicit override). Each probe
 * handles its own env-unset case gracefully.
 */
export async function loadProductionHealth(
  opts: LoadProductionHealthOpts = {}
): Promise<ProductionHealthOverview> {
  const now = opts.now ?? new Date();
  const substrates = opts.substrates ?? PRODUCTION_HEALTH_SUBSTRATES;
  const timeoutPerSubstrateMs = opts.timeoutPerSubstrateMs ?? PER_SUBSTRATE_TIMEOUT_MS;
  const redisUrl = opts.redisUrl ?? process.env.REDIS_URL;

  const probeResults = await Promise.all(
    substrates.map((meta) =>
      probeOne({
        meta,
        redisUrl,
        timeoutMs: timeoutPerSubstrateMs,
        now,
      })
    )
  );

  return {
    loadedAt: now,
    substrates: probeResults,
    summary: summarizeHealth(probeResults),
  };
}
