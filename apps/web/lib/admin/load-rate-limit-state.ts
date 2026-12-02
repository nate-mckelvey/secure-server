/**
 * apps/web/lib/admin/load-rate-limit-state.ts
 *
 * S99 — Server-side loader for the rate-limit section of
 * /admin/production-health (read-only). Closes the loop on the carries
 * 81+87+89+95+96 hardening pass by giving operators visibility into the
 * Redis-side rate-limit counter state.
 *
 * Substrate:
 *   Redis SCAN cursor across the 8 rate-limit prefixes that are
 *   in-scope at S99 (3 per-userId + 5 per-IP). The SCAN is a single
 *   bounded pass — at most `maxKeys` keys collected before truncation.
 *   Per-key value + TTL are pipelined (1 round-trip per batch).
 *
 * Footgun defenses (S99 codifications):
 *   - REDIS SCAN TIMEOUT: bounded by `maxKeys` (default 500) + the
 *     scan loop terminates when (a) cursor returns to 0 OR (b) the
 *     accumulated keys reach maxKeys. Returns `scan_truncated` status
 *     when (b) trips — the admin sees a "scan truncated, refine prefix
 *     filter" banner.
 *   - REDIS DORMANT: REDIS_URL unset → `redis_unconfigured`. Redis
 *     throws → `redis_unreachable` + Sentry capture. Inherits the S97
 *     fail-open posture in the user-perceptible sense (the surface
 *     displays a degraded-state message rather than crashing).
 *
 * Per Q6 sign-off: NO clear-key admin Server Action at S99. Operators
 * who need to reset a counter use `redis-cli DEL <key>` directly; every
 * counter also expires on its own window.
 *
 * NO 'server-only' import here — this module IS server-only by virtue
 * of importing ioredis, but the existing convention (per S97
 * codification at lib/rate-limit/*) leaves the explicit marker for
 * action-time modules that mix client + server concerns.
 */

import { PER_IP_RATE_LIMIT_KEY_PREFIXES } from '@client/shared';
import * as Sentry from '@sentry/nextjs';
import IORedis, { type Redis } from 'ioredis';

/**
 * Canonical set of rate-limit Redis key prefixes — used by the SCAN
 * MATCH pattern + the per-prefix bucketization for KPI display. Must
 * stay in sync with the prefixes emitted by:
 *   - apps/web/lib/rate-limit/force-reauth-rate-limit.ts (S97)
 *   - apps/web/lib/rate-limit/totp-rate-limit.ts (S98)
 *   - apps/web/lib/rate-limit/per-ip.ts (S99; 5 surfaces via @client/shared)
 */
export const RATE_LIMIT_KEY_PREFIXES = [
  'force_reauth:rate:',
  'totp_enroll_verify:rate:',
  'totp_signin_verify:rate:',
  ...Object.values(PER_IP_RATE_LIMIT_KEY_PREFIXES),
] as const;
export type RateLimitKeyPrefix = (typeof RATE_LIMIT_KEY_PREFIXES)[number];

export const DEFAULT_MAX_KEYS = 500;
export const DEFAULT_SCAN_COUNT_HINT = 100;
export const DEFAULT_MAX_SCAN_ITERATIONS = 20;

export interface RateLimitStateKey {
  key: string;
  /** Stringified counter value (Redis INCR semantics — always integer). */
  value: string;
  /** TTL in seconds. -1 if no TTL set (defensive); -2 if key disappeared
   *  between SCAN and pipelined query (race with key eviction). */
  ttlSeconds: number;
  /** Which canonical rate-limit prefix the key belongs to. */
  prefix: RateLimitKeyPrefix;
}

export type RateLimitStateStatus =
  | 'ok'
  | 'redis_unconfigured'
  | 'redis_unreachable'
  | 'scan_truncated';

export interface RateLimitStateResult {
  status: RateLimitStateStatus;
  rows: RateLimitStateKey[];
  /** Total number of keys collected across the SCAN loop. */
  scannedKeys: number;
  /** Number of SCAN iterations performed. */
  scanIterations: number;
  /** Human-readable message for non-ok statuses. */
  message?: string;
}

export interface LoadRateLimitStateOptions {
  /** Restrict the SCAN MATCH to a specific prefix (e.g. only show
   *  per_ip_totp_regenerate_confirm:rate:* keys). Defaults to all prefixes (separate
   *  SCAN per prefix; merged result). */
  prefixFilter?: RateLimitKeyPrefix | 'all';
  /** Cap on the number of keys returned. Defaults to DEFAULT_MAX_KEYS. */
  maxKeys?: number;
  /** Optional client injection for tests. Pass `null` to force the
   *  redis_unconfigured outcome. Omit (undefined) in production to use
   *  the lazy singleton. */
  client?: Redis | null;
}

let _connection: Redis | null = null;

/**
 * S122 — REDIS_KEY_PREFIX namespacing for Cloudways per-app ACL. Must match
 * the rate-limit producer side at apps/web/lib/rate-limit/per-key.ts so the
 * SCAN MATCH pattern targets the namespaced keyspace. IORedis applies the
 * prefix to both write commands AND the SCAN MATCH argument; returned keys
 * also have the prefix stripped on read so per-row display logic stays
 * unchanged. See packages/shared/src/queue.ts JSDoc for the full contract.
 */
/**
 * Exported for test-only assertion of the prefix shape. Not part of the
 * public API; production code MUST NOT call this directly. The returned
 * value is consumed only by the lazy IORedis constructor below.
 */
export function __buildKeyPrefixForTests(): string {
  const prefix = process.env.REDIS_KEY_PREFIX;
  return prefix ? `${prefix}:` : '';
}

function getAdminRateLimitConnection(): Redis | null {
  if (_connection) return _connection;
  const url = process.env.REDIS_URL;
  if (!url) return null;
  _connection = new IORedis(url, {
    maxRetriesPerRequest: 1,
    keyPrefix: __buildKeyPrefixForTests(),
  });
  return _connection;
}

/**
 * Test-only reset hook — distinct from the per-key.ts test-reset (which
 * resets the rate-limit primitive's singleton). The admin observability
 * connection is independent.
 */
export function __resetAdminRateLimitStateConnectionForTests(): void {
  if (_connection) {
    void _connection.quit().catch(() => undefined);
  }
  _connection = null;
}

/**
 * SCAN across the rate-limit key space + return (key, value, TTL) tuples.
 *
 * Algorithm:
 *   1. For each in-scope prefix, run a bounded SCAN loop:
 *        cursor = 0
 *        repeat: cursor, batchKeys = SCAN cursor MATCH <prefix>* COUNT 100
 *        accumulate batchKeys; stop when cursor == 0 OR keysCollected >= maxKeys
 *          OR iterations >= DEFAULT_MAX_SCAN_ITERATIONS
 *   2. Pipeline GET + TTL for all collected keys.
 *   3. Bucket each key into its canonical prefix.
 *
 * Returns a discriminated outcome including `scan_truncated` when the
 * loop bailed early — the admin UI surfaces this with a "refine your
 * prefix filter" hint.
 */
export async function loadRateLimitState(
  opts: LoadRateLimitStateOptions = {}
): Promise<RateLimitStateResult> {
  const conn = opts.client === undefined ? getAdminRateLimitConnection() : opts.client;
  if (!conn) {
    return {
      status: 'redis_unconfigured',
      rows: [],
      scannedKeys: 0,
      scanIterations: 0,
      message:
        'REDIS_URL is unset. Limits are still enforced, with in-memory counters inside each web process that this page cannot read.',
    };
  }

  const maxKeys = opts.maxKeys ?? DEFAULT_MAX_KEYS;
  const prefixFilter = opts.prefixFilter ?? 'all';
  const prefixes =
    prefixFilter === 'all'
      ? RATE_LIMIT_KEY_PREFIXES
      : RATE_LIMIT_KEY_PREFIXES.filter((p) => p === prefixFilter);

  let truncated = false;
  let scanIterations = 0;
  const keys: { key: string; prefix: RateLimitKeyPrefix }[] = [];

  try {
    for (const prefix of prefixes) {
      let cursor = '0';
      let prefixIterations = 0;
      do {
        prefixIterations += 1;
        scanIterations += 1;
        if (prefixIterations > DEFAULT_MAX_SCAN_ITERATIONS) {
          truncated = true;
          break;
        }
        const result = await conn.scan(
          cursor,
          'MATCH',
          `${prefix}*`,
          'COUNT',
          DEFAULT_SCAN_COUNT_HINT
        );
        // ioredis SCAN returns [nextCursor, keys[]].
        const nextCursor = Array.isArray(result) ? String(result[0]) : '0';
        const batch = Array.isArray(result) && Array.isArray(result[1]) ? result[1] : [];
        for (const key of batch) {
          if (keys.length >= maxKeys) {
            truncated = true;
            break;
          }
          keys.push({ key: String(key), prefix });
        }
        if (truncated) break;
        cursor = nextCursor;
      } while (cursor !== '0');
      if (truncated) break;
    }
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'admin_rate_limit_state.scan_failed' },
    });
    return {
      status: 'redis_unreachable',
      rows: [],
      scannedKeys: 0,
      scanIterations,
      message: 'Redis SCAN failed. Try again or check Redis health.',
    };
  }

  if (keys.length === 0) {
    return {
      status: truncated ? 'scan_truncated' : 'ok',
      rows: [],
      scannedKeys: 0,
      scanIterations,
    };
  }

  // Pipeline GET + TTL across all keys for 1 round-trip per batch.
  let pipelineResults: Array<[Error | null, unknown]> | null;
  try {
    const pipeline = conn.pipeline();
    for (const { key } of keys) {
      pipeline.get(key);
      pipeline.ttl(key);
    }
    pipelineResults = (await pipeline.exec()) as Array<[Error | null, unknown]> | null;
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'admin_rate_limit_state.pipeline_failed' },
    });
    return {
      status: 'redis_unreachable',
      rows: [],
      scannedKeys: keys.length,
      scanIterations,
      message: 'Redis pipeline failed mid-load. Try again or check Redis health.',
    };
  }

  const rows: RateLimitStateKey[] = [];
  if (pipelineResults) {
    for (let i = 0; i < keys.length; i++) {
      const valuePair = pipelineResults[i * 2];
      const ttlPair = pipelineResults[i * 2 + 1];
      if (!valuePair || valuePair[0]) continue; // skip on per-cmd error
      if (!ttlPair) continue;
      const rawValue = valuePair[1];
      const rawTtl = ttlPair[1];
      // Key may have evicted between SCAN + GET — value=null on a race.
      // Skip such rows; they don't carry useful operator info.
      if (rawValue === null || rawValue === undefined) continue;
      rows.push({
        key: keys[i]!.key,
        prefix: keys[i]!.prefix,
        value: typeof rawValue === 'string' ? rawValue : String(rawValue),
        ttlSeconds: typeof rawTtl === 'number' ? rawTtl : -2,
      });
    }
  }

  // Stable sort: by prefix then by key for deterministic admin display.
  rows.sort((a, b) => {
    if (a.prefix !== b.prefix) return a.prefix.localeCompare(b.prefix);
    return a.key.localeCompare(b.key);
  });

  return {
    status: truncated ? 'scan_truncated' : 'ok',
    rows,
    scannedKeys: keys.length,
    scanIterations,
    ...(truncated
      ? {
          message: `SCAN truncated at ${keys.length} keys. Refine prefix filter to see fewer.`,
        }
      : {}),
  };
}
