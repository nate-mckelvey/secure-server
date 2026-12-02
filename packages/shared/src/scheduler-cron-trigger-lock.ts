/**
 * packages/shared/src/scheduler-cron-trigger-lock.ts
 *
 * S135 Path BL — Redis SETNX-based reentrancy guard for the admin scheduler-
 * cron trigger-now Server Action. Codifies the NEW LIVE-STATE-MUTATION-SURFACE
 * sub-class element (1) for scheduler-cron mutations.
 *
 * Why a cross-process mutex is load-bearing:
 *   - The admin Server Action runs in apps/web (PM2 process A).
 *   - The scheduler's natural tick runs in apps/scheduler (PM2 process B).
 *   - An in-memory lock would not span the two processes; without a Redis
 *     mutex, an admin trigger that fires within the handler's wall-time of a
 *     natural tick double-triggers the cron's side effects (email sends,
 *     BullMQ enqueues, DELETE-only effects via cleanup-tokens).
 *   - For 'high'-blast crons (reengagement-sweep, weekly-client-digest), a
 *     double-trigger could send duplicate customer emails — CASL/CAN-SPAM
 *     frequency-cap violation. Unrecoverable.
 *
 * Lock semantics:
 *   - `acquireCronTriggerLock(name, ttlMs?)` issues `SET key token NX PX ttl`.
 *     Returns `{ acquired: true, releaseFn }` on success; `{ acquired: false,
 *     secondsRemaining? }` on contention.
 *   - The `token` is per-acquire random; `releaseFn` uses a Lua CAS script
 *     so a holder that overran the TTL cannot accidentally release a
 *     subsequent holder's lock.
 *   - The TTL (default 5 min = 300_000 ms) protects against crashed Server
 *     Actions that never reach the finally-block release.
 *
 * Key shape (Cloudways Redis ACL + 3-segment safety):
 *   `<sys_user>:scheduler-cron-trigger-lock:<name>`
 *
 *   `<sys_user>` comes from REDIS_KEY_PREFIX (S122 codification — prod
 *   Cloudways requires `<sys_user>:*` prefix). When unset (local dev /
 *   tests), the prefix defaults to `'local'` — distinct from BullMQ's
 *   `bull:*` namespace so no collision risk.
 *
 * Failure modes:
 *   - REDIS_URL unset → throws `SchedulerCronTriggerLockUnavailableError`
 *     (caller MUST surface as user-actionable; admin trigger requires Redis).
 *   - Redis throws (network / NOPERM / shutdown) → throws the IORedis error;
 *     caller catches + surfaces via the Server Action's typed error path.
 *
 * @see apps/web/app/admin/scheduler-crons/actions.ts (consumer)
 * @see packages/shared/src/queue.ts getBullPrefix (sibling helper; same prefix env var)
 */

import IORedis, { type Redis } from 'ioredis';
import { randomBytes } from 'node:crypto';

export const DEFAULT_TRIGGER_LOCK_TTL_MS = 300_000;
export const SCHEDULER_CRON_TRIGGER_LOCK_KEY_PREFIX = 'scheduler-cron-trigger-lock';

export class SchedulerCronTriggerLockUnavailableError extends Error {
  constructor() {
    super(
      'Scheduler-cron trigger lock unavailable: REDIS_URL is not set. The admin ' +
        'trigger-now Server Action requires Redis for cross-PM2-process mutex.'
    );
    this.name = 'SchedulerCronTriggerLockUnavailableError';
  }
}

export type AcquireCronTriggerLockResult =
  | { acquired: true; releaseFn: () => Promise<void> }
  | { acquired: false; secondsRemaining: number | null };

/**
 * Compute the Redis key for a cron's trigger lock. The prefix matches the
 * Cloudways per-app ACL contract (S121 / S122): keys must start with the
 * `<sys_user>:` literal prefix. Falls back to `'local'` when
 * REDIS_KEY_PREFIX is unset (local dev / tests) so the key is still well-
 * formed.
 *
 * Exported for direct testing — production callers should use
 * `acquireCronTriggerLock` and not touch the key directly.
 */
export function buildCronTriggerLockKey(name: string): string {
  const prefix = process.env.REDIS_KEY_PREFIX ?? 'local';
  return `${prefix}:${SCHEDULER_CRON_TRIGGER_LOCK_KEY_PREFIX}:${name}`;
}

/**
 * Lua script for the CAS release. `redis.call('GET', KEYS[1]) === ARGV[1]`
 * guards against releasing a successor's lock. Returns 1 if released, 0 if
 * not.
 */
const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
`;

/**
 * Open a fresh IORedis connection. Per the S131 / S132 LIVE-STATE-MUTATION-
 * SURFACE pattern: admin writes use a per-request connection (NOT the shared
 * `getQueueConnection()` singleton) so leaks surface immediately and the
 * admin path doesn't contend with the production producer's pool.
 */
function openConnection(): Redis {
  const url = process.env.REDIS_URL;
  if (!url) throw new SchedulerCronTriggerLockUnavailableError();
  return new IORedis(url, { maxRetriesPerRequest: null, lazyConnect: false });
}

/**
 * Try to acquire the trigger lock for `name`. On success returns a release
 * function that the caller MUST invoke in `finally{}` (idempotent — calling
 * after the TTL has expired is a no-op via the CAS script).
 *
 * On contention returns `{ acquired: false, secondsRemaining }` so the caller
 * can surface the wait time to the admin UI.
 */
export async function acquireCronTriggerLock(
  name: string,
  ttlMs: number = DEFAULT_TRIGGER_LOCK_TTL_MS
): Promise<AcquireCronTriggerLockResult> {
  const key = buildCronTriggerLockKey(name);
  const token = randomBytes(16).toString('hex');
  const connection = openConnection();
  try {
    const setResult = await connection.set(key, token, 'PX', ttlMs, 'NX');
    if (setResult === 'OK') {
      const releaseFn = async (): Promise<void> => {
        const releaseConn = openConnection();
        try {
          await releaseConn.eval(RELEASE_SCRIPT, 1, key, token);
        } finally {
          try {
            await releaseConn.quit();
          } catch {
            // best-effort
          }
        }
      };
      return { acquired: true, releaseFn };
    }
    // Contention — fetch remaining TTL for UI surfacing. PTTL returns -2 if
    // the key has expired between our SETNX miss and the TTL read, and -1
    // if the key exists without a TTL (shouldn't happen with our PX shape).
    let secondsRemaining: number | null = null;
    try {
      const pttl = await connection.pttl(key);
      secondsRemaining = pttl > 0 ? Math.ceil(pttl / 1000) : null;
    } catch {
      secondsRemaining = null;
    }
    return { acquired: false, secondsRemaining };
  } finally {
    try {
      await connection.quit();
    } catch {
      // best-effort
    }
  }
}
