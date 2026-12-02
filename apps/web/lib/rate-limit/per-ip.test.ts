/**
 * apps/web/lib/rate-limit/per-ip.test.ts
 *
 * S99 — Coverage for the per-IP rate-limit consumer + LOAD-BEARING
 * assertions on:
 *   - Each surface uses its own distinct key prefix (no
 *     cross-poisoning — RATE-LIMIT KEY COLLISION footgun).
 *   - No readable client address → the shared 'unknown' bucket, never a
 *     skipped limit (a client cannot land there itself: nginx always
 *     appends the real address).
 *   - IPv4 + IPv6 key construction uses the CIDR-truncated form.
 *   - Budget calibration matches the named constants in @client/shared
 *     (any drift in the constants surfaces here BEFORE hitting prod).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Redis } from 'ioredis';

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
}));

import {
  PER_IP_ADMIN_SET_PASSWORD_MAX_PER_HOUR,
  PER_IP_CREDENTIALS_PASSWORD_RESET_CONFIRM_MAX_PER_HOUR,
  PER_IP_CREDENTIALS_PASSWORD_RESET_REQUEST_MAX_PER_HOUR,
  PER_IP_CREDENTIALS_SIGNIN_MAX_PER_HOUR,
  PER_IP_EMAIL_OTP_DISABLE_CONFIRM_MAX_PER_HOUR,
  PER_IP_FORCE_REAUTH_CONFIRM_MAX_PER_HOUR,
  PER_IP_RATE_LIMIT_WINDOW_SECONDS,
  PER_IP_TOTP_DISABLE_CONFIRM_MAX_PER_HOUR,
  PER_IP_TOTP_REGENERATE_CONFIRM_MAX_PER_HOUR,
  PER_IP_TOTP_SIGNIN_VERIFY_MAX_PER_HOUR,
} from '@client/shared';

import { checkPerIpRateLimit, PER_IP_SURFACE_CONFIGS } from './per-ip';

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

// ===========================================================================
// No readable client address (LOAD-BEARING — no way around the limit)
// ===========================================================================

describe('checkPerIpRateLimit — no readable client address', () => {
  it.each([null, '', 'not-an-ip-address'])(
    'counts %j against the shared unknown bucket instead of skipping',
    async (xForwardedFor) => {
      const incrSpy = vi.fn(async () => 1);
      const client = makeMockRedis({ incr: incrSpy });

      const result = await checkPerIpRateLimit({
        surface: 'totp_regenerate_confirm',
        xForwardedFor,
        client,
      });

      expect(result).toMatchObject({ ok: true, kind: 'allowed' });
      expect(incrSpy).toHaveBeenCalledWith('per_ip_totp_regenerate_confirm:rate:unknown');
    }
  );
});

// ===========================================================================
// IPv4 + IPv6 key construction
// ===========================================================================

describe('checkPerIpRateLimit — IP key construction', () => {
  it('IPv4 → /16 CIDR appended to surface prefix', async () => {
    const incrSpy = vi.fn(async () => 1);
    const client = makeMockRedis({ incr: incrSpy });

    await checkPerIpRateLimit({
      surface: 'totp_regenerate_confirm',
      xForwardedFor: '203.0.113.7',
      client,
    });

    expect(incrSpy).toHaveBeenCalledWith('per_ip_totp_regenerate_confirm:rate:203.0.0.0/16');
  });

  it('IPv6 → /48 CIDR appended to surface prefix', async () => {
    const incrSpy = vi.fn(async () => 1);
    const client = makeMockRedis({ incr: incrSpy });

    await checkPerIpRateLimit({
      surface: 'force_reauth_confirm',
      xForwardedFor: '2001:db8:abcd:1234::1',
      client,
    });

    expect(incrSpy).toHaveBeenCalledWith('per_ip_force_reauth_confirm:rate:2001:db8:abcd::/48');
  });

  it('LOAD-BEARING: keys on the proxy-written entry, not a client-supplied one', async () => {
    const incrSpy = vi.fn(async () => 1);
    const client = makeMockRedis({ incr: incrSpy });

    await checkPerIpRateLimit({
      surface: 'totp_signin_verify',
      xForwardedFor: '203.0.113.7, 198.51.100.42, 127.0.0.1',
      client,
    });

    expect(incrSpy).toHaveBeenCalledWith('per_ip_totp_signin_verify:rate:198.51.0.0/16');
  });
});

// ===========================================================================
// Distinct surface prefixes (LOAD-BEARING — RATE-LIMIT KEY COLLISION defense)
// ===========================================================================

describe('checkPerIpRateLimit — surface prefix isolation', () => {
  it.each([
    ['force_reauth_confirm', 'per_ip_force_reauth_confirm:rate:'],
    ['totp_signin_verify', 'per_ip_totp_signin_verify:rate:'],
    ['totp_disable_confirm', 'per_ip_totp_disable_confirm:rate:'],
    ['totp_regenerate_confirm', 'per_ip_totp_regenerate_confirm:rate:'],
  ] as const)('surface %s uses key prefix %s', async (surface, prefix) => {
    const incrSpy = vi.fn(async () => 1);
    const client = makeMockRedis({ incr: incrSpy });

    await checkPerIpRateLimit({
      surface,
      xForwardedFor: '203.0.113.7',
      client,
    });

    expect(incrSpy).toHaveBeenCalledWith(`${prefix}203.0.0.0/16`);
  });

  it('hitting one surface limit does NOT poison another surface', async () => {
    let regenerateCount = 0;
    let forceReauthCount = 0;
    const client = makeMockRedis({
      incr: async (key: string) => {
        if (key.startsWith('per_ip_totp_regenerate_confirm:rate:')) return ++regenerateCount;
        if (key.startsWith('per_ip_force_reauth_confirm:rate:')) return ++forceReauthCount;
        return 1;
      },
    });

    // Saturate regenerate-codes confirm.
    for (let i = 0; i < PER_IP_TOTP_REGENERATE_CONFIRM_MAX_PER_HOUR + 1; i++) {
      await checkPerIpRateLimit({
        surface: 'totp_regenerate_confirm',
        xForwardedFor: '203.0.113.7',
        client,
      });
    }
    // Force-reauth should still pass.
    const result = await checkPerIpRateLimit({
      surface: 'force_reauth_confirm',
      xForwardedFor: '203.0.113.7',
      client,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('allowed');
  });
});

// ===========================================================================
// Budget calibration (LOAD-BEARING — drift in @client/shared constants
// surfaces here BEFORE hitting prod)
// ===========================================================================

describe('checkPerIpRateLimit — budget calibration', () => {
  it.each([
    ['force_reauth_confirm', PER_IP_FORCE_REAUTH_CONFIRM_MAX_PER_HOUR],
    ['totp_signin_verify', PER_IP_TOTP_SIGNIN_VERIFY_MAX_PER_HOUR],
    ['totp_disable_confirm', PER_IP_TOTP_DISABLE_CONFIRM_MAX_PER_HOUR],
    ['totp_regenerate_confirm', PER_IP_TOTP_REGENERATE_CONFIRM_MAX_PER_HOUR],
    ['email_otp_disable_confirm', PER_IP_EMAIL_OTP_DISABLE_CONFIRM_MAX_PER_HOUR],
    ['admin_set_password', PER_IP_ADMIN_SET_PASSWORD_MAX_PER_HOUR],
    ['credentials_signin', PER_IP_CREDENTIALS_SIGNIN_MAX_PER_HOUR],
    ['credentials_password_reset_request', PER_IP_CREDENTIALS_PASSWORD_RESET_REQUEST_MAX_PER_HOUR],
    ['credentials_password_reset_confirm', PER_IP_CREDENTIALS_PASSWORD_RESET_CONFIRM_MAX_PER_HOUR],
  ] as const)('surface %s budget = %i', (surface, expected) => {
    expect(PER_IP_SURFACE_CONFIGS[surface].maxPerWindow).toBe(expected);
  });

  it('window for all surfaces is 1 hour (3600s)', () => {
    expect(PER_IP_RATE_LIMIT_WINDOW_SECONDS).toBe(3600);
  });

  it('pre-committed budgets: 20 / 30 / 10 / 10 / 10 / 30 / 10 / 10 per hour', () => {
    expect(PER_IP_FORCE_REAUTH_CONFIRM_MAX_PER_HOUR).toBe(20);
    expect(PER_IP_TOTP_SIGNIN_VERIFY_MAX_PER_HOUR).toBe(30);
    expect(PER_IP_TOTP_DISABLE_CONFIRM_MAX_PER_HOUR).toBe(10);
    expect(PER_IP_TOTP_REGENERATE_CONFIRM_MAX_PER_HOUR).toBe(10);
    expect(PER_IP_EMAIL_OTP_DISABLE_CONFIRM_MAX_PER_HOUR).toBe(10);
    expect(PER_IP_CREDENTIALS_SIGNIN_MAX_PER_HOUR).toBe(30);
    expect(PER_IP_CREDENTIALS_PASSWORD_RESET_REQUEST_MAX_PER_HOUR).toBe(10);
    expect(PER_IP_CREDENTIALS_PASSWORD_RESET_CONFIRM_MAX_PER_HOUR).toBe(10);
  });

  it('S299 — admin_set_password budget = 20/h (founder-gated set-password defense-in-depth)', () => {
    expect(PER_IP_ADMIN_SET_PASSWORD_MAX_PER_HOUR).toBe(20);
    expect(PER_IP_SURFACE_CONFIGS.admin_set_password.maxPerWindow).toBe(20);
  });

  it('distinct key prefix per surface (RATE-LIMIT KEY COLLISION footgun)', () => {
    const prefixes = [
      PER_IP_SURFACE_CONFIGS.force_reauth_confirm.keyPrefix,
      PER_IP_SURFACE_CONFIGS.totp_signin_verify.keyPrefix,
      PER_IP_SURFACE_CONFIGS.totp_disable_confirm.keyPrefix,
      PER_IP_SURFACE_CONFIGS.totp_regenerate_confirm.keyPrefix,
      PER_IP_SURFACE_CONFIGS.email_otp_disable_confirm.keyPrefix,
      PER_IP_SURFACE_CONFIGS.admin_set_password.keyPrefix,
      PER_IP_SURFACE_CONFIGS.credentials_signin.keyPrefix,
      PER_IP_SURFACE_CONFIGS.credentials_password_reset_request.keyPrefix,
      PER_IP_SURFACE_CONFIGS.credentials_password_reset_confirm.keyPrefix,
    ];
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });
});

// ===========================================================================
// Outcome shape passthrough
// ===========================================================================

describe('checkPerIpRateLimit — outcome shape', () => {
  it('over-limit returns limited with retryAfter from TTL', async () => {
    const client = makeMockRedis({
      incr: async () => 100,
      ttl: async () => 1234,
    });

    const result = await checkPerIpRateLimit({
      surface: 'totp_disable_confirm',
      xForwardedFor: '203.0.113.7',
      client,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('limited');
    expect(result.retryAfterSeconds).toBe(1234);
  });

  it('null client → redis_unconfigured (Redis-dormant)', async () => {
    const result = await checkPerIpRateLimit({
      surface: 'totp_regenerate_confirm',
      xForwardedFor: '203.0.113.7',
      client: null,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('redis_unconfigured');
  });

  it('Redis throw → redis_unreachable + Sentry capture', async () => {
    const Sentry = await import('@sentry/nextjs');
    const client = makeMockRedis({
      incr: async () => {
        throw new Error('ECONNRESET');
      },
    });

    const result = await checkPerIpRateLimit({
      surface: 'totp_regenerate_confirm',
      xForwardedFor: '203.0.113.7',
      client,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('redis_unreachable');
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });
});
