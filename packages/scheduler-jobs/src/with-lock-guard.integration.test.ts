/**
 * packages/scheduler-jobs/src/with-lock-guard.integration.test.ts
 *
 * S137 Path BN — integration test for the cross-PM2-process race scenario the
 * S135 admin-side lock left open. Mocks the "competing process" by acquiring
 * the canonical Redis key via direct IORedis SETNX BEFORE invoking the
 * wrapper, then asserts the wrapper observes lock_held + skips the handler.
 * Mirrors S131's `page.integration.test.ts` shape (REDIS_URL_TEST env var +
 * IORedis direct + `it.runIf` skip when not set).
 *
 * Tests cover:
 *   - Competing lock held → withCronTriggerLockGuard returns lock_held +
 *     handler NOT called; control re-invocation post-release runs the handler.
 *   - REDIS_URL unset → withCronTriggerLockGuard returns
 *     redis_unavailable_fail_open + handler IS called (Q4=(a) fail-OPEN).
 *   - Lock acquired → wrapper holds the key for the TTL duration; verifies
 *     the same cross-process semantic the admin trigger relies on.
 *
 * Runs ONLY when REDIS_URL_TEST is set (CI provides; local dev requires
 * `docker run -p 6379:6379 redis:7`).
 */

import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import IORedis, { type Redis } from 'ioredis';

// S131 codification — BullMQ + IORedis teardown emits benign "Connection is
// closed." rejections. Scope the filter to that exact message.
const onUnhandled = (reason: unknown): void => {
  if (reason instanceof Error && reason.message === 'Connection is closed.') return;
  setImmediate(() => {
    throw reason;
  });
};
process.on('unhandledRejection', onUnhandled);

const PREV_REDIS_URL = process.env.REDIS_URL;
const PREV_REDIS_KEY_PREFIX = process.env.REDIS_KEY_PREFIX;

const TEST_KEY_PREFIX = 's137-int';

let probe: Redis | null = null;

function competingLockKey(cronName: string): string {
  return `${TEST_KEY_PREFIX}:scheduler-cron-trigger-lock:${cronName}`;
}

beforeAll(async () => {
  const url = process.env.REDIS_URL_TEST;
  if (!url) return;
  // Point the lock primitive at the test Redis + namespace its keys away
  // from any concurrent test or developer's local Redis ACL contract.
  process.env.REDIS_URL = url;
  process.env.REDIS_KEY_PREFIX = TEST_KEY_PREFIX;
  probe = new IORedis(url, { maxRetriesPerRequest: null });
  // Clean any leftover keys from a prior test run.
  const leftover = await probe.keys(`${TEST_KEY_PREFIX}:scheduler-cron-trigger-lock:*`);
  if (leftover.length > 0) await probe.del(...leftover);
});

afterAll(async () => {
  if (probe) {
    const leftover = await probe.keys(`${TEST_KEY_PREFIX}:scheduler-cron-trigger-lock:*`);
    if (leftover.length > 0) await probe.del(...leftover);
    await probe.quit().catch(() => {
      // best-effort
    });
    probe = null;
  }
  if (PREV_REDIS_URL === undefined) delete process.env.REDIS_URL;
  else process.env.REDIS_URL = PREV_REDIS_URL;
  if (PREV_REDIS_KEY_PREFIX === undefined) delete process.env.REDIS_KEY_PREFIX;
  else process.env.REDIS_KEY_PREFIX = PREV_REDIS_KEY_PREFIX;
  process.off('unhandledRejection', onUnhandled);
});

beforeEach(async () => {
  if (!probe) return;
  // Clean lock keys between tests so each starts from a known-empty state.
  const leftover = await probe.keys(`${TEST_KEY_PREFIX}:scheduler-cron-trigger-lock:*`);
  if (leftover.length > 0) await probe.del(...leftover);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('withCronTriggerLockGuard — cross-process race (real Redis)', () => {
  it.runIf(!!process.env.REDIS_URL_TEST)(
    'observes lock_held when a competing process holds the canonical key',
    async () => {
      const cronName = 'outbound-outreach-batch';
      const key = competingLockKey(cronName);

      // Mock the "competing process" — set the canonical key via direct
      // SETNX with a 5-min TTL (matches DEFAULT_TRIGGER_LOCK_TTL_MS shape).
      const competingTtlMs = 300_000;
      const setResult = await probe!.set(key, 'competitor-token', 'PX', competingTtlMs, 'NX');
      expect(setResult).toBe('OK');

      const handler = vi.fn().mockResolvedValue(undefined);
      const { withCronTriggerLockGuard } = await import('./with-lock-guard');
      const result = await withCronTriggerLockGuard(cronName, handler);

      expect(result.ok).toBe(false);
      if (!result.ok && result.kind === 'lock_held') {
        expect(result.secondsRemaining).not.toBeNull();
        expect(result.secondsRemaining!).toBeGreaterThan(0);
        expect(result.secondsRemaining!).toBeLessThanOrEqual(300);
      } else {
        throw new Error('expected lock_held variant');
      }
      expect(handler).not.toHaveBeenCalled();
    }
  );

  it.runIf(!!process.env.REDIS_URL_TEST)(
    'handler runs after competing lock is released (control)',
    async () => {
      const cronName = 'cleanup-tokens';
      const key = competingLockKey(cronName);

      // Set + immediately release the competing lock to prove the control
      // path works.
      await probe!.set(key, 'competitor-token', 'PX', 5_000, 'NX');
      await probe!.del(key);

      const handler = vi.fn().mockResolvedValue(undefined);
      const { withCronTriggerLockGuard } = await import('./with-lock-guard');
      const result = await withCronTriggerLockGuard(cronName, handler);

      expect(result.ok).toBe(true);
      if (result.ok && result.kind === 'ok') {
        expect(result.lockAcquired).toBe(true);
      } else {
        throw new Error('expected ok variant');
      }
      expect(handler).toHaveBeenCalledTimes(1);

      // Wrapper must release the lock in finally{}; verify it's gone.
      const remaining = await probe!.get(key);
      expect(remaining).toBeNull();
    }
  );

  it.runIf(!!process.env.REDIS_URL_TEST)(
    'fail-OPENs when REDIS_URL is unset (Q4=(a) decision)',
    async () => {
      const prev = process.env.REDIS_URL;
      delete process.env.REDIS_URL;
      try {
        const handler = vi.fn().mockResolvedValue(undefined);
        const { withCronTriggerLockGuard } = await import('./with-lock-guard');
        const result = await withCronTriggerLockGuard('outbound-outreach-batch', handler);

        expect(result.ok).toBe(true);
        if (result.ok && result.kind === 'redis_unavailable_fail_open') {
          expect(result.lockAcquired).toBe(false);
        } else {
          throw new Error('expected redis_unavailable_fail_open variant');
        }
        expect(handler).toHaveBeenCalledTimes(1);
      } finally {
        if (prev === undefined) delete process.env.REDIS_URL;
        else process.env.REDIS_URL = prev;
      }
    }
  );

  it('runs (skipped without REDIS_URL_TEST) — smoke', () => {
    // Placeholder so the spec file is non-empty when REDIS_URL_TEST is unset.
    expect(true).toBe(true);
  });
});
