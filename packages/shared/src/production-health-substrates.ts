/**
 * packages/shared/src/production-health-substrates.ts
 *
 * S140 Path BQ — Metadata-only registry of every substrate probed by the
 * /admin/production-health dashboard. Single source of truth for the
 * substrate slug + per-substrate label + per-substrate critical-vs-warning
 * classification. Decouples the metadata from the per-substrate probe
 * implementations so consumers that only need the metadata (e.g. unit tests,
 * documentation generation) do not pull DB / Redis deps.
 *
 * Mirrors the S133 SCHEDULED_CRON_JOBS registry shape — single source-of-
 * truth decoupled from the loader; future substrate adds (Sentry, Cloudways
 * droplet, GitHub API, MCP-public reachability) append a registry entry
 * without churning the loader's shape.
 *
 * `critical` classification drives the rollup summary at the page-side KPI
 * section:
 *
 *   - true  → an `unreachable` reading flips the page-level "overall" status
 *     to `degraded` (DB / Redis are critical for any incoming request path).
 *   - false → an `unreachable` reading surfaces as a per-substrate warning
 *     but does NOT degrade the overall status.
 *
 * Adding a substrate: append a registry entry + extend the loader's switch
 * statement with the per-substrate probe. The page renders ALL registry
 * entries in registry order; no UI churn required for additions.
 */

export type ProductionHealthSubstrateSlug = 'db' | 'redis';

export interface ProductionHealthSubstrateMeta {
  /** Stable slug — used as a map key + URL fragment + audit-log scope. */
  slug: ProductionHealthSubstrateSlug;
  /** Human-readable label rendered in the per-substrate card. */
  label: string;
  /**
   * When `true`, an `unreachable` reading flips the overall page status to
   * `degraded`. When `false`, the substrate's unhealthy state surfaces as a
   * per-substrate warning only. (All chassis substrates are currently
   * critical; the flag remains for future non-critical additions.)
   */
  critical: boolean;
  /** Brief description rendered as the substrate card's tooltip / body text. */
  description: string;
}

/**
 * Canonical registry. Order mirrors the page-side render order.
 * Treat as readonly at runtime — consumers MUST NOT mutate.
 */
export const PRODUCTION_HEALTH_SUBSTRATES: readonly ProductionHealthSubstrateMeta[] = [
  {
    slug: 'db',
    label: 'MySQL (primary)',
    critical: true,
    description:
      'Primary relational store backing every request. Probe: SELECT 1 round-trip ' +
      'via the @client/db drizzle proxy. An unreachable reading degrades the overall ' +
      'page status — DB-down means request flow is broken.',
  },
  {
    slug: 'redis',
    label: 'Redis (BullMQ + per-IP rate limit)',
    critical: true,
    description:
      'BullMQ orchestrator substrate + per-IP rate-limit backing store. Probe: ' +
      'PING round-trip via a per-request fresh IORedis connection (NOT the shared ' +
      'getQueueConnection() singleton — admin reads do not contend with the production ' +
      'producer pool). An unreachable reading degrades the overall page status.',
  },
];

/**
 * Lookup by slug. Returns `null` when the slug is unknown (forward-compatible
 * with substrates removed from the registry).
 */
export function findProductionHealthSubstrate(slug: string): ProductionHealthSubstrateMeta | null {
  return PRODUCTION_HEALTH_SUBSTRATES.find((s) => s.slug === slug) ?? null;
}
