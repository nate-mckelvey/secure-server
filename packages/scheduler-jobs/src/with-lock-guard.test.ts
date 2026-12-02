/**
 * packages/scheduler-jobs/src/with-lock-guard.test.ts
 *
 * S137 Path BN — unit tests for the `withCronTriggerLockGuard` helper.
 * Mocks `@client/shared` to stub `acquireCronTriggerLock` + the logger so
 * tests are pure (no real Redis).
 *
 * Cases:
 *   - happy path: lock acquired → handler runs → lock released → ok variant
 *   - lock-held: lock not acquired → lock_held variant with secondsRemaining
 *   - redis-unavailable (SchedulerCronTriggerLockUnavailableError thrown by
 *     acquireCronTriggerLock): handler runs fail-OPEN; redis_unavailable_fail_open
 *     variant returned (Q4=(a) decision)
 *   - acquire-throws-other-error: handler still runs fail-OPEN (defense)
 *   - handler-throws-after-lock-acquired: lock released; handler_threw variant
 *   - handler-throws-during-fail-open: handler_threw variant with lockAcquired=false
 *   - lock-release-fails-after-handler-success: handler_threw NOT returned;
 *     warning logged; ok variant still returned
 *   - TTL-override: custom ttlMs passed through to acquireCronTriggerLock
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { SchedulerCronTriggerLockUnavailableError } from '@client/shared';
import type * as ClientShared from '@client/shared';

const mocks = vi.hoisted(() => ({
  acquireSpy: vi.fn(),
  releaseSpy: vi.fn().mockResolvedValue(undefined),
  loggerWarn: vi.fn(),
  loggerInfo: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof ClientShared>();
  return {
    ...actual,
    acquireCronTriggerLock: (...args: unknown[]) => mocks.acquireSpy(...args),
    logger: {
      info: mocks.loggerInfo,
      warn: mocks.loggerWarn,
      error: mocks.loggerError,
    },
  };
});

import { withCronTriggerLockGuard, type LockGuardResult } from './with-lock-guard';
import { DEFAULT_TRIGGER_LOCK_TTL_MS } from '@client/shared';

beforeEach(() => {
  mocks.acquireSpy.mockReset();
  mocks.releaseSpy.mockReset().mockResolvedValue(undefined);
  mocks.loggerWarn.mockReset();
  mocks.loggerInfo.mockReset();
  mocks.loggerError.mockReset();
});

describe('withCronTriggerLockGuard — happy path', () => {
  it('acquires lock, runs handler, releases lock, returns ok variant', async () => {
    mocks.acquireSpy.mockResolvedValue({ acquired: true, releaseFn: mocks.releaseSpy });
    const handler = vi.fn().mockResolvedValue(undefined);

    const result = await withCronTriggerLockGuard('reengagement-sweep', handler);

    expect(result.ok).toBe(true);
    if (result.ok && result.kind === 'ok') {
      expect(result.lockAcquired).toBe(true);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    } else {
      throw new Error('expected ok variant');
    }
    expect(handler).toHaveBeenCalledTimes(1);
    expect(mocks.releaseSpy).toHaveBeenCalledTimes(1);
  });

  it('passes the default TTL to acquireCronTriggerLock', async () => {
    mocks.acquireSpy.mockResolvedValue({ acquired: true, releaseFn: mocks.releaseSpy });
    const handler = vi.fn().mockResolvedValue(undefined);

    await withCronTriggerLockGuard('cleanup-tokens', handler);

    expect(mocks.acquireSpy).toHaveBeenCalledWith('cleanup-tokens', DEFAULT_TRIGGER_LOCK_TTL_MS);
  });

  it('honors a custom ttlMs override', async () => {
    mocks.acquireSpy.mockResolvedValue({ acquired: true, releaseFn: mocks.releaseSpy });
    const handler = vi.fn().mockResolvedValue(undefined);

    await withCronTriggerLockGuard('cleanup-tokens', handler, { ttlMs: 30_000 });

    expect(mocks.acquireSpy).toHaveBeenCalledWith('cleanup-tokens', 30_000);
  });
});

describe('withCronTriggerLockGuard — lock contention', () => {
  it('returns lock_held variant when acquire returns acquired=false', async () => {
    mocks.acquireSpy.mockResolvedValue({ acquired: false, secondsRemaining: 42 });
    const handler = vi.fn().mockResolvedValue(undefined);

    const result = await withCronTriggerLockGuard('reengagement-sweep', handler);

    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === 'lock_held') {
      expect(result.secondsRemaining).toBe(42);
    } else {
      throw new Error('expected lock_held variant');
    }
    expect(handler).not.toHaveBeenCalled();
    expect(mocks.releaseSpy).not.toHaveBeenCalled();
  });

  it('propagates secondsRemaining=null when acquire returns null', async () => {
    mocks.acquireSpy.mockResolvedValue({ acquired: false, secondsRemaining: null });
    const handler = vi.fn().mockResolvedValue(undefined);

    const result = await withCronTriggerLockGuard('reengagement-sweep', handler);

    if (!result.ok && result.kind === 'lock_held') {
      expect(result.secondsRemaining).toBeNull();
    } else {
      throw new Error('expected lock_held variant');
    }
  });
});

describe('withCronTriggerLockGuard — fail-OPEN on Redis unavailable (Q4=(a))', () => {
  it('runs handler without lock when SchedulerCronTriggerLockUnavailableError thrown', async () => {
    mocks.acquireSpy.mockRejectedValue(new SchedulerCronTriggerLockUnavailableError());
    const handler = vi.fn().mockResolvedValue(undefined);

    const result = await withCronTriggerLockGuard('reengagement-sweep', handler);

    expect(result.ok).toBe(true);
    if (result.ok && result.kind === 'redis_unavailable_fail_open') {
      expect(result.lockAcquired).toBe(false);
    } else {
      throw new Error('expected redis_unavailable_fail_open variant');
    }
    expect(handler).toHaveBeenCalledTimes(1);
    expect(mocks.releaseSpy).not.toHaveBeenCalled();
    expect(mocks.loggerWarn).toHaveBeenCalled();
  });

  it('runs handler fail-OPEN when acquire throws a non-canonical error too', async () => {
    mocks.acquireSpy.mockRejectedValue(new Error('NOPERM: AUTH first'));
    const handler = vi.fn().mockResolvedValue(undefined);

    const result = await withCronTriggerLockGuard('reengagement-sweep', handler);

    expect(result.ok).toBe(true);
    if (result.ok && result.kind === 'redis_unavailable_fail_open') {
      expect(result.lockAcquired).toBe(false);
    } else {
      throw new Error('expected redis_unavailable_fail_open variant');
    }
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('returns handler_threw variant with lockAcquired=false when handler throws during fail-OPEN', async () => {
    mocks.acquireSpy.mockRejectedValue(new SchedulerCronTriggerLockUnavailableError());
    const handler = vi.fn().mockRejectedValue(new Error('boom'));

    const result = await withCronTriggerLockGuard('reengagement-sweep', handler);

    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === 'handler_threw') {
      expect(result.lockAcquired).toBe(false);
      expect(result.error.message).toBe('boom');
    } else {
      throw new Error('expected handler_threw variant');
    }
  });
});

describe('withCronTriggerLockGuard — handler errors with lock acquired', () => {
  it('returns handler_threw variant with lockAcquired=true; releases the lock', async () => {
    mocks.acquireSpy.mockResolvedValue({ acquired: true, releaseFn: mocks.releaseSpy });
    const handler = vi.fn().mockRejectedValue(new Error('boom'));

    const result = await withCronTriggerLockGuard('reengagement-sweep', handler);

    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === 'handler_threw') {
      expect(result.lockAcquired).toBe(true);
      expect(result.error.message).toBe('boom');
    } else {
      throw new Error('expected handler_threw variant');
    }
    expect(mocks.releaseSpy).toHaveBeenCalledTimes(1);
  });

  it('wraps non-Error throws in an Error instance', async () => {
    mocks.acquireSpy.mockResolvedValue({ acquired: true, releaseFn: mocks.releaseSpy });
    const handler = vi.fn().mockRejectedValue('plain string boom');

    const result = await withCronTriggerLockGuard('reengagement-sweep', handler);

    if (!result.ok && result.kind === 'handler_threw') {
      expect(result.error).toBeInstanceOf(Error);
      expect(result.error.message).toBe('plain string boom');
    } else {
      throw new Error('expected handler_threw variant');
    }
  });
});

describe('withCronTriggerLockGuard — lock release failure', () => {
  it('logs warn but returns ok variant when releaseFn throws after handler success', async () => {
    const releaseSpy = vi.fn().mockRejectedValue(new Error('release fail'));
    mocks.acquireSpy.mockResolvedValue({ acquired: true, releaseFn: releaseSpy });
    const handler = vi.fn().mockResolvedValue(undefined);

    const result: LockGuardResult = await withCronTriggerLockGuard('reengagement-sweep', handler);

    expect(result.ok).toBe(true);
    if (result.ok && result.kind === 'ok') {
      expect(result.lockAcquired).toBe(true);
    } else {
      throw new Error('expected ok variant');
    }
    expect(mocks.loggerWarn).toHaveBeenCalled();
    const warnCalls = mocks.loggerWarn.mock.calls;
    const releaseFailedCall = warnCalls.find(
      ([msg]) => typeof msg === 'string' && msg === 'scheduler-cron.lock.release_failed'
    );
    expect(releaseFailedCall).toBeDefined();
  });

  it('still returns handler_threw when both handler AND release throw', async () => {
    const releaseSpy = vi.fn().mockRejectedValue(new Error('release fail'));
    mocks.acquireSpy.mockResolvedValue({ acquired: true, releaseFn: releaseSpy });
    const handler = vi.fn().mockRejectedValue(new Error('handler fail'));

    const result = await withCronTriggerLockGuard('reengagement-sweep', handler);

    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === 'handler_threw') {
      expect(result.error.message).toBe('handler fail');
    } else {
      throw new Error('expected handler_threw variant');
    }
  });
});
