/**
 * apps/web/lib/trusted-device-mint.test.ts
 *
 * S103 — Tests for mintTrustedDeviceForUser. Validates the cap-check +
 * persist + cookie-sign + audit path with @client/db helpers mocked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  countActive: vi.fn(),
  insertTrusted: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock('@client/db', () => ({
  countActiveTrustedDevicesByUserId: (...args: unknown[]) => mocks.countActive(...args),
  insertTrustedDevice: (...args: unknown[]) => mocks.insertTrusted(...args),
}));

vi.mock('./audit-log', () => ({
  auditLog: (...args: unknown[]) => mocks.auditLog(...args),
}));

const ORIGINAL_AUTH_SECRET = process.env.AUTH_SECRET;

beforeEach(() => {
  process.env.AUTH_SECRET = 'test-secret-do-not-use-in-prod-32-bytes-min-x';
  vi.clearAllMocks();
});

afterEach(() => {
  if (ORIGINAL_AUTH_SECRET === undefined) {
    delete process.env.AUTH_SECRET;
  } else {
    process.env.AUTH_SECRET = ORIGINAL_AUTH_SECRET;
  }
});

import { mintTrustedDeviceForUser } from './trusted-device-mint';

describe('mintTrustedDeviceForUser — happy path', () => {
  it('mints CSPRNG token + signs cookie + INSERTs row + audits', async () => {
    mocks.countActive.mockResolvedValue(2);
    mocks.insertTrusted.mockResolvedValue({ ok: true, id: 99 });
    mocks.auditLog.mockResolvedValue(undefined);

    const result = await mintTrustedDeviceForUser({
      userId: 42,
      factor: 'totp',
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      xForwardedFor: '203.0.113.7',
      trustedAt: new Date('2026-05-18T12:00:00Z'),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deviceId).toBe(99);
    expect(result.cookieValue).toContain('.'); // <plaintext>.<sig>
    expect(result.cookieMaxAgeSeconds).toBe(30 * 24 * 60 * 60);
    expect(result.expiresAt.getTime()).toBe(
      new Date('2026-06-17T12:00:00Z').getTime() // +30 days
    );

    // INSERT was called with the parsed user-agent label + truncated IP
    expect(mocks.insertTrusted).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 42,
        userAgentLabel: 'Chrome on macOS',
        truncatedIp: '203.0.0.0/16',
        deviceName: 'Chrome on macOS', // falls back to UA label when no override
      })
    );
    expect(mocks.auditLog).toHaveBeenCalled();
  });

  it('honours explicit deviceName override', async () => {
    mocks.countActive.mockResolvedValue(0);
    mocks.insertTrusted.mockResolvedValue({ ok: true, id: 1 });
    mocks.auditLog.mockResolvedValue(undefined);

    const result = await mintTrustedDeviceForUser({
      userId: 42,
      factor: 'webauthn',
      userAgent: null,
      xForwardedFor: null,
      deviceName: 'My work laptop',
    });

    expect(result.ok).toBe(true);
    expect(mocks.insertTrusted).toHaveBeenCalledWith(
      expect.objectContaining({ deviceName: 'My work laptop' })
    );
  });
});

describe('mintTrustedDeviceForUser — cap enforcement (Q3 sign-off)', () => {
  it('rejects with max_active when activeCount >= cap', async () => {
    mocks.countActive.mockResolvedValue(10);

    const result = await mintTrustedDeviceForUser({
      userId: 42,
      factor: 'totp',
      userAgent: null,
      xForwardedFor: null,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('max_active');
    if (result.kind !== 'max_active') return;
    expect(result.maxAllowed).toBe(10);
    expect(mocks.insertTrusted).not.toHaveBeenCalled();
  });

  it('accepts when activeCount = cap - 1', async () => {
    mocks.countActive.mockResolvedValue(9);
    mocks.insertTrusted.mockResolvedValue({ ok: true, id: 1 });
    mocks.auditLog.mockResolvedValue(undefined);

    const result = await mintTrustedDeviceForUser({
      userId: 42,
      factor: 'totp',
      userAgent: null,
      xForwardedFor: null,
    });

    expect(result.ok).toBe(true);
  });
});

describe('mintTrustedDeviceForUser — persist failure surfaced', () => {
  it('returns persist_failed when insert ok=false', async () => {
    mocks.countActive.mockResolvedValue(0);
    mocks.insertTrusted.mockResolvedValue({
      ok: false,
      kind: 'persist_failed',
      error: new Error('lock timeout'),
    });

    const result = await mintTrustedDeviceForUser({
      userId: 42,
      factor: 'totp',
      userAgent: null,
      xForwardedFor: null,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });
});

describe('mintTrustedDeviceForUser — factor metadata', () => {
  it('audit payload records the factor (totp/webauthn/recovery_code)', async () => {
    mocks.countActive.mockResolvedValue(0);
    mocks.insertTrusted.mockResolvedValue({ ok: true, id: 1 });
    mocks.auditLog.mockResolvedValue(undefined);

    await mintTrustedDeviceForUser({
      userId: 42,
      factor: 'recovery_code',
      userAgent: null,
      xForwardedFor: null,
    });

    const auditCall = mocks.auditLog.mock.calls[0]?.[0] as {
      payload?: { factor?: string };
    };
    expect(auditCall.payload?.factor).toBe('recovery_code');
  });
});
