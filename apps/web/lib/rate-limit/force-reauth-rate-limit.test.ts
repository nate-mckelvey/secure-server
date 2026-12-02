/**
 * apps/web/lib/rate-limit/force-reauth-rate-limit.test.ts
 *
 * S97 — coverage for the FIRST app-side rate-limit primitive. Asserts:
 *   - Happy path: under-limit returns `allowed` with remaining count
 *   - Over-limit path: returns `limited` with retryAfter
 *   - Fail-open: REDIS_URL unset → `redis_unconfigured`
 *   - Fail-open: Redis throws → `redis_unreachable` + Sentry capture
 *   - First request sets EXPIRE (window starts at the first request)
 *   - Subsequent requests within the window do NOT reset EXPIRE
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Redis } from 'ioredis';

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
}));

import { checkForceReauthRateLimit } from './force-reauth-rate-limit';

function makeMockRedis(
  opts: {
    incr?: (key: string) => Promise<number>;
    expire?: (key: string, secs: number) => Promise<number>;
    ttl?: (key: string) => Promise<number>;
  } = {}
): Redis {
  return {
    incr: vi.fn(opts.incr ?? (async () => 1)),
    expire: vi.fn(opts.expire ?? (async () => 1)),
    ttl: vi.fn(opts.ttl ?? (async () => 60 * 60)),
  } as unknown as Redis;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('checkForceReauthRateLimit', () => {
  describe('happy path under limit', () => {
    it('first request returns allowed with remaining=4 + sets EXPIRE', async () => {
      const client = makeMockRedis({ incr: async () => 1 });

      const result = await checkForceReauthRateLimit({ userId: 42, client });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('allowed');
      if (result.kind !== 'allowed') return;
      expect(result.count).toBe(1);
      expect(result.remaining).toBe(4);
      // EXPIRE was set on the first request.
      expect(client.expire).toHaveBeenCalledWith('force_reauth:rate:user:42', 24 * 60 * 60);
    });

    it('second request returns allowed with remaining=3 + does NOT call EXPIRE', async () => {
      const client = makeMockRedis({ incr: async () => 2 });

      const result = await checkForceReauthRateLimit({ userId: 42, client });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('allowed');
      if (result.kind !== 'allowed') return;
      expect(result.count).toBe(2);
      expect(result.remaining).toBe(3);
      expect(client.expire).not.toHaveBeenCalled();
    });

    it('fifth request returns allowed with remaining=0 (boundary)', async () => {
      const client = makeMockRedis({ incr: async () => 5 });

      const result = await checkForceReauthRateLimit({ userId: 42, client });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('allowed');
      if (result.kind !== 'allowed') return;
      expect(result.remaining).toBe(0);
    });
  });

  describe('limited (over-limit)', () => {
    it('sixth request returns limited with retryAfter from TTL', async () => {
      const client = makeMockRedis({
        incr: async () => 6,
        ttl: async () => 3600,
      });

      const result = await checkForceReauthRateLimit({ userId: 42, client });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.kind).toBe('limited');
      expect(result.count).toBe(6);
      expect(result.retryAfterSeconds).toBe(3600);
    });

    it('falls back to full window when TTL lookup throws', async () => {
      const client = makeMockRedis({
        incr: async () => 10,
        ttl: async () => {
          throw new Error('redis down');
        },
      });

      const result = await checkForceReauthRateLimit({ userId: 42, client });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.kind).toBe('limited');
      expect(result.retryAfterSeconds).toBe(24 * 60 * 60);
    });

    it('falls back to full window when TTL returns -1 (no expiry)', async () => {
      const client = makeMockRedis({
        incr: async () => 7,
        ttl: async () => -1,
      });

      const result = await checkForceReauthRateLimit({ userId: 42, client });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.kind).toBe('limited');
      expect(result.retryAfterSeconds).toBe(24 * 60 * 60);
    });
  });

  describe('fail-open (LOAD-BEARING)', () => {
    it('returns redis_unconfigured when client is explicitly null', async () => {
      const result = await checkForceReauthRateLimit({ userId: 42, client: null });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('redis_unconfigured');
    });

    it('returns redis_unreachable when INCR throws + captures to Sentry', async () => {
      const Sentry = await import('@sentry/nextjs');
      const client = makeMockRedis({
        incr: async () => {
          throw new Error('ECONNRESET');
        },
      });

      const result = await checkForceReauthRateLimit({ userId: 42, client });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('redis_unreachable');
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    });
  });

  describe('key shape', () => {
    it('per-userId key isolation (userId 42 vs 99 are independent)', async () => {
      const incrSpy = vi.fn(async () => 1);
      const client = makeMockRedis({ incr: incrSpy });

      await checkForceReauthRateLimit({ userId: 42, client });
      await checkForceReauthRateLimit({ userId: 99, client });

      expect(incrSpy).toHaveBeenNthCalledWith(1, 'force_reauth:rate:user:42');
      expect(incrSpy).toHaveBeenNthCalledWith(2, 'force_reauth:rate:user:99');
    });
  });
});
