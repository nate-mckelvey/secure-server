/**
 * apps/web/lib/rate-limit/per-key.test.ts
 *
 * S99 — Coverage for the generic per-key rate-limit primitive +
 * LOAD-BEARING byte-for-byte parity vs the S97 force-reauth + S98 totp
 * inline expressions. The parity tests are the safety net for the
 * rule-of-three consolidation: any drift in the per-key primitive must
 * fail the parity assertions BEFORE breaking the production
 * `force_reauth:rate:user:*` + `totp_*_verify:rate:user:*` semantics.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import type { Redis } from 'ioredis';

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
}));

import {
  checkPerKeyRateLimit,
  __buildKeyPrefixForTests,
  __resetMemoryRateLimitForTests,
} from './per-key';
import { checkForceReauthRateLimit } from './force-reauth-rate-limit';
import { checkTotpEnrollVerifyRateLimit, checkTotpSignInVerifyRateLimit } from './totp-rate-limit';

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
  __resetMemoryRateLimitForTests();
  vi.clearAllMocks();
});

// ===========================================================================
// Core primitive coverage
// ===========================================================================

describe('checkPerKeyRateLimit — core primitive', () => {
  describe('happy path under limit', () => {
    it('first request returns allowed with remaining = max - 1 + sets EXPIRE', async () => {
      const client = makeMockRedis({ incr: async () => 1 });

      const result = await checkPerKeyRateLimit({
        key: 'test:rate:user:42',
        maxPerWindow: 5,
        windowSeconds: 86400,
        sentryArea: 'test_rate_limit',
        client,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('allowed');
      if (result.kind !== 'allowed') return;
      expect(result.count).toBe(1);
      expect(result.remaining).toBe(4);
      expect(client.expire).toHaveBeenCalledWith('test:rate:user:42', 86400);
    });

    it('second request returns allowed + does NOT call EXPIRE', async () => {
      const client = makeMockRedis({ incr: async () => 2 });

      const result = await checkPerKeyRateLimit({
        key: 'test:rate:user:42',
        maxPerWindow: 5,
        windowSeconds: 86400,
        sentryArea: 'test_rate_limit',
        client,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('allowed');
      if (result.kind !== 'allowed') return;
      expect(result.count).toBe(2);
      expect(result.remaining).toBe(3);
      expect(client.expire).not.toHaveBeenCalled();
    });

    it('at-boundary request returns allowed with remaining = 0', async () => {
      const client = makeMockRedis({ incr: async () => 5 });

      const result = await checkPerKeyRateLimit({
        key: 'test:rate:user:42',
        maxPerWindow: 5,
        windowSeconds: 86400,
        sentryArea: 'test_rate_limit',
        client,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('allowed');
      if (result.kind !== 'allowed') return;
      expect(result.remaining).toBe(0);
    });
  });

  describe('limited (over-limit)', () => {
    it('over-limit request returns limited with retryAfter from TTL', async () => {
      const client = makeMockRedis({
        incr: async () => 6,
        ttl: async () => 3600,
      });

      const result = await checkPerKeyRateLimit({
        key: 'test:rate:user:42',
        maxPerWindow: 5,
        windowSeconds: 86400,
        sentryArea: 'test_rate_limit',
        client,
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.kind).toBe('limited');
      expect(result.count).toBe(6);
      expect(result.retryAfterSeconds).toBe(3600);
    });

    it('falls back to windowSeconds when TTL throws', async () => {
      const client = makeMockRedis({
        incr: async () => 10,
        ttl: async () => {
          throw new Error('redis down');
        },
      });

      const result = await checkPerKeyRateLimit({
        key: 'test:rate:user:42',
        maxPerWindow: 5,
        windowSeconds: 86400,
        sentryArea: 'test_rate_limit',
        client,
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.retryAfterSeconds).toBe(86400);
    });

    it('falls back to windowSeconds when TTL returns -1 (no expiry)', async () => {
      const client = makeMockRedis({
        incr: async () => 7,
        ttl: async () => -1,
      });

      const result = await checkPerKeyRateLimit({
        key: 'test:rate:user:42',
        maxPerWindow: 5,
        windowSeconds: 86400,
        sentryArea: 'test_rate_limit',
        client,
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.retryAfterSeconds).toBe(86400);
    });
  });

  describe('without Redis the limit still applies (LOAD-BEARING)', () => {
    it.each([
      ['unconfigured', () => null],
      [
        'unreachable',
        () =>
          makeMockRedis({
            incr: async () => {
              throw new Error('ECONNRESET');
            },
          }),
      ],
    ])('Redis %s: counts in memory and limits past the budget', async (_label, makeClient) => {
      const call = () =>
        checkPerKeyRateLimit({
          key: 'test:rate:memory',
          maxPerWindow: 3,
          windowSeconds: 60,
          sentryArea: 'test_rate_limit',
          client: makeClient(),
        });
      for (let i = 0; i < 3; i++) expect((await call()).ok).toBe(true);
      const fourth = await call();
      expect(fourth).toMatchObject({ ok: false, kind: 'limited', count: 4 });
      if (!fourth.ok) expect(fourth.retryAfterSeconds).toBeGreaterThan(0);
    });

    it('the in-memory window resets after windowSeconds', async () => {
      vi.useFakeTimers();
      try {
        const call = () =>
          checkPerKeyRateLimit({
            key: 'test:rate:window',
            maxPerWindow: 1,
            windowSeconds: 60,
            sentryArea: 'test_rate_limit',
            client: null,
          });
        expect((await call()).ok).toBe(true);
        expect((await call()).ok).toBe(false);
        vi.advanceTimersByTime(60_001);
        expect((await call()).ok).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('Redis missing or failing, under budget', () => {
    it('returns redis_unconfigured when client explicitly null', async () => {
      const result = await checkPerKeyRateLimit({
        key: 'test:rate:user:42',
        maxPerWindow: 5,
        windowSeconds: 86400,
        sentryArea: 'test_rate_limit',
        client: null,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('redis_unconfigured');
    });

    it('returns redis_unreachable + captures to Sentry when INCR throws', async () => {
      const Sentry = await import('@sentry/nextjs');
      const client = makeMockRedis({
        incr: async () => {
          throw new Error('ECONNRESET');
        },
      });

      const result = await checkPerKeyRateLimit({
        key: 'test:rate:user:42',
        maxPerWindow: 5,
        windowSeconds: 86400,
        sentryArea: 'test_rate_limit',
        sentryExtra: { userId: 42 },
        client,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('redis_unreachable');
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      const call = vi.mocked(Sentry.captureException).mock.calls[0];
      const context = call?.[1] as { tags?: unknown; extra?: unknown } | undefined;
      expect(context?.tags).toEqual({ area: 'test_rate_limit' });
      expect(context?.extra).toEqual({ key: 'test:rate:user:42', userId: 42 });
    });
  });

  describe('key shape', () => {
    it('uses the exact key supplied (no transformation)', async () => {
      const incrSpy = vi.fn(async () => 1);
      const client = makeMockRedis({ incr: incrSpy });

      await checkPerKeyRateLimit({
        key: 'per_ip_totp_signin_verify:rate:203.0.0.0/16',
        maxPerWindow: 30,
        windowSeconds: 3600,
        sentryArea: 'test',
        client,
      });

      expect(incrSpy).toHaveBeenCalledWith('per_ip_totp_signin_verify:rate:203.0.0.0/16');
    });

    it('distinct keys are isolated counters', async () => {
      const incrSpy = vi.fn(async () => 1);
      const client = makeMockRedis({ incr: incrSpy });

      await checkPerKeyRateLimit({
        key: 'a:1',
        maxPerWindow: 5,
        windowSeconds: 3600,
        sentryArea: 't',
        client,
      });
      await checkPerKeyRateLimit({
        key: 'b:2',
        maxPerWindow: 5,
        windowSeconds: 3600,
        sentryArea: 't',
        client,
      });

      expect(incrSpy).toHaveBeenNthCalledWith(1, 'a:1');
      expect(incrSpy).toHaveBeenNthCalledWith(2, 'b:2');
    });
  });
});

// ===========================================================================
// LOAD-BEARING parity vs the S97 + S98 delegate facades
// ===========================================================================
//
// These assertions lock the S97 force-reauth-rate-limit + the S98 totp-
// rate-limit modules' observable behavior to per-key.ts. If a future
// change to per-key.ts drifts the discriminated outcome shape OR the
// underlying INCR/EXPIRE/TTL sequence, these tests fail BEFORE prod
// rate-limit semantics regress.

describe('LOAD-BEARING parity: force-reauth-rate-limit ↔ per-key', () => {
  it('first request: allowed + remaining = 4 + EXPIRE 24h', async () => {
    const client = makeMockRedis({ incr: async () => 1 });

    const result = await checkForceReauthRateLimit({ userId: 42, client });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('allowed');
    if (result.kind !== 'allowed') return;
    expect(result.count).toBe(1);
    expect(result.remaining).toBe(4);
    expect(client.expire).toHaveBeenCalledWith('force_reauth:rate:user:42', 86400);
  });

  it('over-limit: limited + retryAfter from TTL', async () => {
    const client = makeMockRedis({
      incr: async () => 6,
      ttl: async () => 1800,
    });

    const result = await checkForceReauthRateLimit({ userId: 42, client });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('limited');
    expect(result.retryAfterSeconds).toBe(1800);
  });

  it('redis_unconfigured passthrough', async () => {
    const result = await checkForceReauthRateLimit({ userId: 42, client: null });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('redis_unconfigured');
  });

  it('preserves per-userId key isolation', async () => {
    const incrSpy = vi.fn(async () => 1);
    const client = makeMockRedis({ incr: incrSpy });
    await checkForceReauthRateLimit({ userId: 42, client });
    await checkForceReauthRateLimit({ userId: 99, client });
    expect(incrSpy).toHaveBeenNthCalledWith(1, 'force_reauth:rate:user:42');
    expect(incrSpy).toHaveBeenNthCalledWith(2, 'force_reauth:rate:user:99');
  });
});

describe('LOAD-BEARING parity: totp-rate-limit ↔ per-key', () => {
  describe('checkTotpEnrollVerifyRateLimit', () => {
    it('first request uses totp_enroll_verify key + EXPIRE 1h', async () => {
      const incrSpy = vi.fn(async () => 1);
      const expireSpy = vi.fn(async () => 1);
      const client = makeMockRedis({ incr: incrSpy, expire: expireSpy });

      const result = await checkTotpEnrollVerifyRateLimit({ userId: 42, client });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('allowed');
      if (result.kind !== 'allowed') return;
      expect(result.remaining).toBe(4); // TOTP_ENROLL_VERIFY_MAX_PER_HOUR - 1
      expect(incrSpy).toHaveBeenCalledWith('totp_enroll_verify:rate:user:42');
      expect(expireSpy).toHaveBeenCalledWith('totp_enroll_verify:rate:user:42', 3600);
    });

    it('over-limit returns limited', async () => {
      const client = makeMockRedis({
        incr: async () => 6,
        ttl: async () => 1234,
      });

      const result = await checkTotpEnrollVerifyRateLimit({ userId: 42, client });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.retryAfterSeconds).toBe(1234);
    });

    it('null client → redis_unconfigured', async () => {
      const result = await checkTotpEnrollVerifyRateLimit({ userId: 42, client: null });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('redis_unconfigured');
    });
  });

  describe('checkTotpSignInVerifyRateLimit', () => {
    it('first request uses totp_signin_verify key + EXPIRE 1h', async () => {
      const incrSpy = vi.fn(async () => 1);
      const expireSpy = vi.fn(async () => 1);
      const client = makeMockRedis({ incr: incrSpy, expire: expireSpy });

      const result = await checkTotpSignInVerifyRateLimit({ userId: 42, client });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('allowed');
      if (result.kind !== 'allowed') return;
      expect(result.remaining).toBe(4); // TOTP_SIGNIN_VERIFY_MAX_PER_HOUR - 1
      expect(incrSpy).toHaveBeenCalledWith('totp_signin_verify:rate:user:42');
      expect(expireSpy).toHaveBeenCalledWith('totp_signin_verify:rate:user:42', 3600);
    });

    it('enrollment counter + signin counter are isolated', async () => {
      const incrSpy = vi.fn(async () => 1);
      const client = makeMockRedis({ incr: incrSpy });

      await checkTotpEnrollVerifyRateLimit({ userId: 42, client });
      await checkTotpSignInVerifyRateLimit({ userId: 42, client });

      expect(incrSpy).toHaveBeenNthCalledWith(1, 'totp_enroll_verify:rate:user:42');
      expect(incrSpy).toHaveBeenNthCalledWith(2, 'totp_signin_verify:rate:user:42');
    });

    it('null client → redis_unconfigured', async () => {
      const result = await checkTotpSignInVerifyRateLimit({ userId: 42, client: null });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.kind).toBe('redis_unconfigured');
    });
  });
});

// ===========================================================================
// S122 — REDIS_KEY_PREFIX namespacing for Cloudways per-app ACL
// ===========================================================================

describe('__buildKeyPrefixForTests / REDIS_KEY_PREFIX (S122)', () => {
  const originalPrefix = process.env.REDIS_KEY_PREFIX;

  beforeEach(() => {
    delete process.env.REDIS_KEY_PREFIX;
  });

  // afterEach restores via the outer beforeEach reset above.
  afterAll(() => {
    if (originalPrefix === undefined) {
      delete process.env.REDIS_KEY_PREFIX;
    } else {
      process.env.REDIS_KEY_PREFIX = originalPrefix;
    }
  });

  it('returns empty string when REDIS_KEY_PREFIX is unset (legacy / local dev)', () => {
    delete process.env.REDIS_KEY_PREFIX;
    expect(__buildKeyPrefixForTests()).toBe('');
  });

  it("returns '${REDIS_KEY_PREFIX}:' when set (prod Cloudways shape)", () => {
    process.env.REDIS_KEY_PREFIX = 'appuser123';
    expect(__buildKeyPrefixForTests()).toBe('appuser123:');
  });

  it('treats empty string as unset', () => {
    process.env.REDIS_KEY_PREFIX = '';
    expect(__buildKeyPrefixForTests()).toBe('');
  });

  it('does not double-apply the colon separator (env value MUST NOT include trailing colon)', () => {
    process.env.REDIS_KEY_PREFIX = 'ajskderntv';
    const result = __buildKeyPrefixForTests();
    // Exactly ONE colon at the end — IORedis keyPrefix would otherwise
    // produce keys like `ajskderntv::rl:...` if the env value already had a
    // colon. Documenting via assertion that the env value is the bare
    // sys_user (no trailing colon).
    expect(result).toMatch(/^[^:]+:$/);
    expect(result).toBe('ajskderntv:');
  });
});
