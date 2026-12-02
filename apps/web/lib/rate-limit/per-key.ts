/**
 * apps/web/lib/rate-limit/per-key.ts
 *
 * S99 — Generic per-key rate-limit primitive. RULE-OF-THREE CONSOLIDATION:
 * the S97 force-reauth-rate-limit + the S98 totp-rate-limit (2 surfaces)
 * + the S99 per-ip variant (5 surfaces) = 8 distinct rate-limit consumers
 * across N=3 architectural shapes (per-userId / per-userId-totp / per-IP).
 * That triggers the consolidation per S97's "Future N=2 consumer triggers
 * consolidating into a generic `rate-limit/per-key.ts` primitive
 * (rule-of-three)" comment.
 *
 * S104 — THIN DELEGATE SHAPE CODIFIED CANONICAL-PERMANENT (carry-86
 * CLOSED PERMANENTLY).
 *   After 5 sessions of accumulating thin delegates (S97 force-reauth +
 *   S98 totp + S99 per-ip + S102 webauthn + S103 trusted-device), the
 *   per-surface delegate pattern is the codified canonical shape for any
 *   new rate-limit surface. Each delegate:
 *     - Lives in apps/web/lib/rate-limit/<surface>-rate-limit.ts
 *     - Imports surface-specific budget constants from `@client/shared`
 *     - Constructs the namespaced Redis key (e.g. `force_reauth:rate:user:42`)
 *     - Delegates to `checkPerKeyRateLimit` with the surface's `sentryArea` tag
 *     - Re-exports `__resetPerKeyRateLimitConnectionForTests` for test isolation
 *
 *   FUTURE SURFACES MUST add a thin delegate; DO NOT inline `checkPerKeyRateLimit`
 *   at the call site. Reasons:
 *     - Namespace isolation: the key prefix lives in ONE place per surface
 *     - Test isolation: delegate-scoped `__reset...ForTests` hook keeps
 *       per-surface Redis client lifecycle isolated
 *     - Budget readability: the surface-specific `MAX_PER_HOUR` constants
 *       stay co-located with the delegate, not scattered across action files
 *     - Sentry partitioning: each delegate's `sentryArea` tag enables
 *       per-surface filtering in production telemetry
 *   The earlier S97-S103 carry-86 "deprecation" framing was a temporary
 *   uncertainty pending the 5-session stabilization window; S104 promotes
 *   the delegate shape from deprecated-pending to CANONICAL-PERMANENT.
 *
 * Algorithm (preserved verbatim from S97 + S98 inline expressions):
 *   - INCR the supplied key. If count == 1, set EXPIRE = windowSeconds.
 *     The window starts at the FIRST request, not at server boot, so the
 *     user's perceived rate-limit horizon matches their first action.
 *   - If count > maxPerWindow → kind: 'limited' with retryAfterSeconds
 *     pulled from TTL (with a defensive fallback to windowSeconds).
 *   - Else → kind: 'allowed' with remaining = maxPerWindow - count.
 *
 * Without Redis the limit still applies (LOAD-BEARING):
 *   - REDIS_URL unset → counted in this process's memory; reported as
 *     kind: 'redis_unconfigured' while under budget. This is the normal
 *     local-dev path AND, today, production (no Redis is provisioned).
 *   - Redis call throws → same in-memory count, kind: 'redis_unreachable',
 *     plus a Sentry capture with the supplied sentryArea tag.
 *   Over budget, both return kind: 'limited' like Redis would. The memory
 *   store is per process (client-web runs one) and resets on restart, so
 *   it is a floor, not a replacement for Redis — but a sign-in or 2FA
 *   brute force is never unthrottled because a dependency is missing.
 *
 * Connection singleton:
 *   ONE lazy IORedis client shared across ALL rate-limit consumers (the 3
 *   prior modules each had their own; consolidating into one halves the
 *   connection count and removes a lifecycle-isolation footgun where one
 *   delegate's __reset hook didn't affect the other). Tests inject a mock
 *   client via the `client` option; production uses the singleton.
 *
 * Key prefix construction:
 *   The caller owns key construction — pass a fully-qualified key like
 *   `force_reauth:rate:user:42`. The primitive does NOT validate the
 *   prefix shape; that's a delegate concern (cross-poisoning footgun is
 *   addressed at the delegate layer via distinct prefixes).
 *
 * Byte-for-byte parity:
 *   per-key.test.ts asserts that for matching inputs (key, maxPerWindow,
 *   windowSeconds), this primitive produces identical outcomes to the S97
 *   + S98 inline expressions. Locked in so the consolidation can't
 *   silently regress prod rate-limit state.
 */

import * as Sentry from '@sentry/nextjs';
import IORedis, { type Redis } from 'ioredis';

let _connection: Redis | null = null;

/**
 * S122 — REDIS_KEY_PREFIX namespacing for Cloudways per-app ACL. When set,
 * IORedis automatically prefixes every key on this connection with
 * `${REDIS_KEY_PREFIX}:`, so the existing per-call key shapes (e.g.
 * `force_reauth:rate:user:42`) become `${prefix}:force_reauth:rate:user:42`
 * on the wire — ACL-compliant on Cloudways AND transparent to call sites.
 * Empty string (env unset) → no prefix, legacy shape preserved for local
 * dev + CI. See packages/shared/src/queue.ts for the BullMQ-side analog +
 * the full ACL contract.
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

/**
 * Lazy Redis client. Reuses `process.env.REDIS_URL`. Separate from the
 * BullMQ connection in @client/shared/queue because rate-limit is a web-
 * side concern (BullMQ lives in the worker) and a dedicated client
 * isolates lifecycle (rate-limit Redis errors don't take down the queue).
 */
function getRateLimitConnection(): Redis | null {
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
 * Test-only reset hook — clears the lazy singleton so subsequent calls
 * re-read the env. Unit tests use this to swap mock clients between
 * cases.
 */
export function __resetPerKeyRateLimitConnectionForTests(): void {
  if (_connection) {
    void _connection.quit().catch(() => undefined);
  }
  _connection = null;
}

export type PerKeyRateLimitOutcome =
  | { ok: true; kind: 'allowed'; count: number; remaining: number }
  | { ok: true; kind: 'redis_unconfigured' }
  | { ok: true; kind: 'redis_unreachable' }
  | { ok: false; kind: 'limited'; count: number; retryAfterSeconds: number };

export interface CheckPerKeyRateLimitOptions {
  /**
   * Fully-qualified Redis key (delegate owns prefix construction). E.g.
   * `force_reauth:rate:user:42` or `per_ip_unsubscribe:rate:203.0.0.0/16`.
   */
  key: string;
  /** Max requests allowed within the window. */
  maxPerWindow: number;
  /** Window size in seconds. */
  windowSeconds: number;
  /** Tag for Sentry breadcrumb area on Redis error. */
  sentryArea: string;
  /** Extra context for Sentry on error (e.g. userId, truncatedIp). */
  sentryExtra?: Record<string, unknown>;
  /**
   * Optional client injection for tests. Pass `null` to force the
   * redis_unconfigured outcome without touching the singleton. Pass a
   * mock Redis to assert key shape + outcome. Omit (undefined) in
   * production to use the lazy singleton.
   */
  client?: Redis | null;
}

/**
 * Check + increment the rate-limit counter for the supplied key.
 *
 * Returns a discriminated outcome. Callers (delegates) translate the
 * outcome into surface-specific typed errors at the action layer.
 *
 * Pure-by-side-effect modulo Redis — the only DB-adjacent state is the
 * counter row.
 */
const memoryCounters = new Map<string, { count: number; resetAt: number }>();
const MEMORY_COUNTER_SWEEP_SIZE = 10_000;

/** Test-only: forget every in-memory counter. */
export function __resetMemoryRateLimitForTests(): void {
  memoryCounters.clear();
}

function countInMemory(
  opts: CheckPerKeyRateLimitOptions,
  underBudget: { ok: true; kind: 'redis_unconfigured' | 'redis_unreachable' }
): PerKeyRateLimitOutcome {
  const now = Date.now();
  if (memoryCounters.size >= MEMORY_COUNTER_SWEEP_SIZE) {
    for (const [k, v] of memoryCounters) if (v.resetAt <= now) memoryCounters.delete(k);
  }
  let entry = memoryCounters.get(opts.key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + opts.windowSeconds * 1000 };
    memoryCounters.set(opts.key, entry);
  }
  entry.count += 1;
  if (entry.count > opts.maxPerWindow) {
    return {
      ok: false,
      kind: 'limited',
      count: entry.count,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  return underBudget;
}

export async function checkPerKeyRateLimit(
  opts: CheckPerKeyRateLimitOptions
): Promise<PerKeyRateLimitOutcome> {
  const conn = opts.client === undefined ? getRateLimitConnection() : opts.client;
  if (!conn) {
    return countInMemory(opts, { ok: true, kind: 'redis_unconfigured' });
  }

  let count: number;
  try {
    count = await conn.incr(opts.key);
    if (count === 1) {
      // First request in the window — set the window TTL.
      await conn.expire(opts.key, opts.windowSeconds);
    }
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: opts.sentryArea },
      extra: { key: opts.key, ...(opts.sentryExtra ?? {}) },
    });
    return countInMemory(opts, { ok: true, kind: 'redis_unreachable' });
  }

  if (count > opts.maxPerWindow) {
    // Read TTL to compute retryAfter. Best-effort; if it fails (race
    // with key eviction, network blip), fall back to the full window.
    let retryAfterSeconds = opts.windowSeconds;
    try {
      const ttl = await conn.ttl(opts.key);
      if (typeof ttl === 'number' && ttl > 0) {
        retryAfterSeconds = ttl;
      }
    } catch {
      // Swallow; the fallback above is correct.
    }
    return { ok: false, kind: 'limited', count, retryAfterSeconds };
  }

  return {
    ok: true,
    kind: 'allowed',
    count,
    remaining: opts.maxPerWindow - count,
  };
}
