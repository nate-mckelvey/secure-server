/**
 * packages/shared/src/scheduler-cron-trigger-lock.test.ts
 *
 * S135 — Unit tests for the Redis SETNX-based reentrancy guard. Mocks IORedis
 * via vi.mock so the tests are pure (no real Redis required).
 *
 * Cases:
 *   1. acquire-success: SET key token NX PX ttl returns 'OK' → acquired=true
 *      + releaseFn returned.
 *   2. acquire-already-locked: SET returns null + PTTL returns N ms → acquired=false
 *      + secondsRemaining derived.
 *   3. acquire-already-locked-pttl-error: SET returns null + PTTL throws →
 *      acquired=false + secondsRemaining=null (defensive).
 *   4. release-success: releaseFn calls eval with the Lua CAS script + token
 *      + key.
 *   5. release-token-mismatch: returning 0 from the script is silently
 *      swallowed (idempotent; TTL already expired).
 *   6. REDIS_URL unset → throws SchedulerCronTriggerLockUnavailableError.
 *   7. Lock key namespacing — REDIS_KEY_PREFIX env (S121 Cloudways ACL).
 *   8. Lock key namespacing — defaults to 'local' when env unset.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const ioredisMocks = vi.hoisted(() => {
  const ctorCalls: string[] = [];
  const setSpy = vi.fn();
  const pttlSpy = vi.fn();
  const evalSpy = vi.fn();
  const quitSpy = vi.fn().mockResolvedValue('OK');
  const reset = () => {
    ctorCalls.length = 0;
    setSpy.mockReset();
    pttlSpy.mockReset();
    evalSpy.mockReset();
    quitSpy.mockReset().mockResolvedValue('OK');
  };
  return { ctorCalls, setSpy, pttlSpy, evalSpy, quitSpy, reset };
});

vi.mock('ioredis', () => {
  const ctor = vi.fn().mockImplementation((url: string) => {
    ioredisMocks.ctorCalls.push(url);
    return {
      set: (...args: unknown[]) => ioredisMocks.setSpy(...args),
      pttl: (key: string) => ioredisMocks.pttlSpy(key),
      eval: (...args: unknown[]) => ioredisMocks.evalSpy(...args),
      quit: () => ioredisMocks.quitSpy(),
    };
  });
  return { default: ctor };
});

import {
  acquireCronTriggerLock,
  buildCronTriggerLockKey,
  DEFAULT_TRIGGER_LOCK_TTL_MS,
  SCHEDULER_CRON_TRIGGER_LOCK_KEY_PREFIX,
  SchedulerCronTriggerLockUnavailableError,
} from './scheduler-cron-trigger-lock';

describe('scheduler-cron-trigger-lock', () => {
  const PREV_REDIS_URL = process.env.REDIS_URL;
  const PREV_REDIS_KEY_PREFIX = process.env.REDIS_KEY_PREFIX;

  beforeEach(() => {
    ioredisMocks.reset();
    process.env.REDIS_URL = 'redis://localhost:6379/0';
    delete process.env.REDIS_KEY_PREFIX;
  });

  afterEach(() => {
    if (PREV_REDIS_URL === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = PREV_REDIS_URL;
    if (PREV_REDIS_KEY_PREFIX === undefined) delete process.env.REDIS_KEY_PREFIX;
    else process.env.REDIS_KEY_PREFIX = PREV_REDIS_KEY_PREFIX;
  });

  describe('buildCronTriggerLockKey', () => {
    it('defaults to "local" prefix when REDIS_KEY_PREFIX is unset', () => {
      delete process.env.REDIS_KEY_PREFIX;
      const key = buildCronTriggerLockKey('reengagement-sweep');
      expect(key).toBe('local:scheduler-cron-trigger-lock:reengagement-sweep');
    });

    it('uses REDIS_KEY_PREFIX when set (Cloudways ACL contract)', () => {
      process.env.REDIS_KEY_PREFIX = 'appuser123';
      const key = buildCronTriggerLockKey('cleanup-tokens');
      expect(key).toBe('appuser123:scheduler-cron-trigger-lock:cleanup-tokens');
    });

    it('embeds the canonical prefix constant', () => {
      const key = buildCronTriggerLockKey('outbound-outreach-batch');
      expect(key).toContain(SCHEDULER_CRON_TRIGGER_LOCK_KEY_PREFIX);
    });
  });

  describe('acquireCronTriggerLock', () => {
    it('returns acquired=true + releaseFn when SET NX returns OK', async () => {
      ioredisMocks.setSpy.mockResolvedValue('OK');
      const result = await acquireCronTriggerLock('reengagement-sweep');
      expect(result.acquired).toBe(true);
      if (result.acquired) {
        expect(typeof result.releaseFn).toBe('function');
      }
      // SET was called with NX + PX + ttl
      expect(ioredisMocks.setSpy).toHaveBeenCalledTimes(1);
      const args = ioredisMocks.setSpy.mock.calls[0]!;
      expect(args[0]).toBe('local:scheduler-cron-trigger-lock:reengagement-sweep');
      // args[1] is a random token
      expect(typeof args[1]).toBe('string');
      expect((args[1] as string).length).toBe(32); // 16 bytes hex
      expect(args[2]).toBe('PX');
      expect(args[3]).toBe(DEFAULT_TRIGGER_LOCK_TTL_MS);
      expect(args[4]).toBe('NX');
    });

    it('honors a custom ttlMs override', async () => {
      ioredisMocks.setSpy.mockResolvedValue('OK');
      await acquireCronTriggerLock('cleanup-tokens', 5_000);
      const args = ioredisMocks.setSpy.mock.calls[0]!;
      expect(args[3]).toBe(5_000);
    });

    it('returns acquired=false + secondsRemaining when SET fails + PTTL returns >0', async () => {
      ioredisMocks.setSpy.mockResolvedValue(null);
      ioredisMocks.pttlSpy.mockResolvedValue(12_500);
      const result = await acquireCronTriggerLock('reengagement-sweep');
      expect(result.acquired).toBe(false);
      if (!result.acquired) {
        expect(result.secondsRemaining).toBe(13); // ceil(12500/1000)
      }
    });

    it('returns acquired=false + secondsRemaining=null when PTTL returns -2 or -1', async () => {
      ioredisMocks.setSpy.mockResolvedValue(null);
      ioredisMocks.pttlSpy.mockResolvedValue(-2);
      const result = await acquireCronTriggerLock('reengagement-sweep');
      expect(result.acquired).toBe(false);
      if (!result.acquired) {
        expect(result.secondsRemaining).toBeNull();
      }
    });

    it('returns acquired=false + secondsRemaining=null when PTTL throws', async () => {
      ioredisMocks.setSpy.mockResolvedValue(null);
      ioredisMocks.pttlSpy.mockRejectedValue(new Error('NOPERM'));
      const result = await acquireCronTriggerLock('reengagement-sweep');
      expect(result.acquired).toBe(false);
      if (!result.acquired) {
        expect(result.secondsRemaining).toBeNull();
      }
    });

    it('throws SchedulerCronTriggerLockUnavailableError when REDIS_URL is unset', async () => {
      delete process.env.REDIS_URL;
      await expect(acquireCronTriggerLock('reengagement-sweep')).rejects.toBeInstanceOf(
        SchedulerCronTriggerLockUnavailableError
      );
    });

    it('releaseFn calls eval with the CAS script + key + token', async () => {
      ioredisMocks.setSpy.mockResolvedValue('OK');
      ioredisMocks.evalSpy.mockResolvedValue(1);
      const result = await acquireCronTriggerLock('reengagement-sweep');
      expect(result.acquired).toBe(true);
      if (!result.acquired) return;
      const setArgs = ioredisMocks.setSpy.mock.calls[0]!;
      const token = setArgs[1];
      await result.releaseFn();
      expect(ioredisMocks.evalSpy).toHaveBeenCalledTimes(1);
      const evalArgs = ioredisMocks.evalSpy.mock.calls[0]!;
      // eval(script, numKeys, key, token)
      expect(evalArgs[1]).toBe(1);
      expect(evalArgs[2]).toBe('local:scheduler-cron-trigger-lock:reengagement-sweep');
      expect(evalArgs[3]).toBe(token);
      // Lua script GETs + DELs only on CAS match
      expect(evalArgs[0]).toContain("redis.call('GET', KEYS[1])");
      expect(evalArgs[0]).toContain("redis.call('DEL', KEYS[1])");
    });

    it('releaseFn silently swallows token-mismatch (CAS returns 0)', async () => {
      ioredisMocks.setSpy.mockResolvedValue('OK');
      ioredisMocks.evalSpy.mockResolvedValue(0);
      const result = await acquireCronTriggerLock('reengagement-sweep');
      if (!result.acquired) return;
      // Should not throw — TTL is the suspenders for crashed actions.
      await expect(result.releaseFn()).resolves.toBeUndefined();
    });

    it('uses sys_user-namespaced key when REDIS_KEY_PREFIX is set', async () => {
      process.env.REDIS_KEY_PREFIX = 'appuser123';
      ioredisMocks.setSpy.mockResolvedValue('OK');
      await acquireCronTriggerLock('reengagement-sweep');
      const args = ioredisMocks.setSpy.mock.calls[0]!;
      expect(args[0]).toBe('appuser123:scheduler-cron-trigger-lock:reengagement-sweep');
    });

    it('quits the acquire-side connection in finally', async () => {
      ioredisMocks.setSpy.mockResolvedValue('OK');
      await acquireCronTriggerLock('reengagement-sweep');
      expect(ioredisMocks.quitSpy).toHaveBeenCalled();
    });
  });
});
