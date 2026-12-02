/**
 * packages/scheduler-jobs/src/with-lock-guard.ts
 *
 * S137 Path BN — wraps a cron handler invocation with the canonical Redis
 * SETNX trigger-lock (S135's `acquireCronTriggerLock`) and returns a
 * discriminated result variant. The internal helper for
 * `triggerCronHandler(name)` in dispatch.ts so BOTH callers (admin trigger
 * Server Action + scheduler natural tick) inherit the same reentrancy
 * semantics through a single acquisition site (Q1=(b) decision; collapses
 * the cross-PM2-process race window the S135 admin-side lock left open).
 *
 * Fail-OPEN on Redis unavailable (Q4=(a) decision): when REDIS_URL is unset
 * OR `acquireCronTriggerLock` throws for any infrastructure reason, the
 * wrapper runs the handler WITHOUT lock acquisition and signals the
 * degraded state via the `redis_unavailable_fail_open` result kind. The
 * rationale: scheduler natural-tick is the canonical execution path; a
 * Redis outage must not forfeit cron execution. The admin trigger ALSO
 * inherits fail-OPEN through this shared path — the S135 design's
 * admin-side fail-CLOSED on Redis-down was an artifact of acquisition
 * site, not an intentional asymmetry. With Q1=(b) the design becomes:
 * lock-held is fail-CLOSED for both (admin sees the locked-variant banner;
 * scheduler skips + writes the audit row); Redis-unavailable is fail-OPEN
 * for both (handler runs anyway; degraded state surfaced via the result
 * variant for the caller to log + audit appropriately).
 *
 * Lock contention (lock_held) is fail-CLOSED — the SAME race-window
 * protection S135 shipped (someone else is running the handler; we skip).
 *
 * @see packages/shared/src/scheduler-cron-trigger-lock.ts (the canonical lock primitive)
 * @see packages/scheduler-jobs/src/dispatch.ts (the consumer)
 * @see apps/scheduler/crons.ts (natural-tick caller path)
 * @see apps/web/app/admin/scheduler-crons/actions.ts (admin-trigger caller path)
 */

import {
  acquireCronTriggerLock,
  DEFAULT_TRIGGER_LOCK_TTL_MS,
  SchedulerCronTriggerLockUnavailableError,
  logger,
} from '@client/shared';

export type LockGuardResult =
  | {
      ok: true;
      kind: 'ok';
      durationMs: number;
      lockAcquired: true;
    }
  | {
      ok: true;
      kind: 'redis_unavailable_fail_open';
      durationMs: number;
      lockAcquired: false;
    }
  | {
      ok: false;
      kind: 'lock_held';
      secondsRemaining: number | null;
    }
  | {
      ok: false;
      kind: 'handler_threw';
      durationMs: number;
      lockAcquired: boolean;
      error: Error;
    };

export interface WithCronTriggerLockGuardOptions {
  ttlMs?: number;
}

async function runFailOpen(
  name: string,
  fn: () => Promise<void>,
  reason: string
): Promise<LockGuardResult> {
  logger.warn('scheduler-cron.lock.redis_unavailable_fail_open', {
    cronName: name,
    reason,
  });
  const startedMs = Date.now();
  try {
    await fn();
    return {
      ok: true,
      kind: 'redis_unavailable_fail_open',
      durationMs: Date.now() - startedMs,
      lockAcquired: false,
    };
  } catch (handlerErr) {
    const error = handlerErr instanceof Error ? handlerErr : new Error(String(handlerErr));
    return {
      ok: false,
      kind: 'handler_threw',
      durationMs: Date.now() - startedMs,
      lockAcquired: false,
      error,
    };
  }
}

export async function withCronTriggerLockGuard(
  name: string,
  fn: () => Promise<void>,
  opts: WithCronTriggerLockGuardOptions = {}
): Promise<LockGuardResult> {
  const ttlMs = opts.ttlMs ?? DEFAULT_TRIGGER_LOCK_TTL_MS;

  let lockResult: Awaited<ReturnType<typeof acquireCronTriggerLock>>;
  try {
    lockResult = await acquireCronTriggerLock(name, ttlMs);
  } catch (err) {
    if (err instanceof SchedulerCronTriggerLockUnavailableError) {
      return runFailOpen(name, fn, err.message);
    }
    return runFailOpen(name, fn, err instanceof Error ? err.message : String(err));
  }

  if (!lockResult.acquired) {
    return {
      ok: false,
      kind: 'lock_held',
      secondsRemaining: lockResult.secondsRemaining,
    };
  }

  const startedMs = Date.now();
  let result: LockGuardResult;
  try {
    await fn();
    result = {
      ok: true,
      kind: 'ok',
      durationMs: Date.now() - startedMs,
      lockAcquired: true,
    };
  } catch (handlerErr) {
    const error = handlerErr instanceof Error ? handlerErr : new Error(String(handlerErr));
    result = {
      ok: false,
      kind: 'handler_threw',
      durationMs: Date.now() - startedMs,
      lockAcquired: true,
      error,
    };
  }
  try {
    await lockResult.releaseFn();
  } catch (releaseErr) {
    logger.warn('scheduler-cron.lock.release_failed', {
      cronName: name,
      error: releaseErr instanceof Error ? releaseErr.message : String(releaseErr),
    });
  }
  return result;
}
