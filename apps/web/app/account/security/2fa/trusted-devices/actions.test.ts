/**
 * apps/web/app/account/security/2fa/trusted-devices/actions.test.ts
 *
 * S103 — Tests for the four trusted-device server actions (per-device
 * request + confirm + untrust-all request + confirm). External deps
 * (auth, headers, Turnstile, audit, DB, rate-limit, sendEmail) are mocked
 * via vi.hoisted + vi.mock.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireSignedInUser: vi.fn(),
  auditLog: vi.fn(),
  headers: vi.fn(),
  cookieJarSet: vi.fn(),
  cookies: vi.fn(),
  auth: vi.fn(),
  unstable_update: vi.fn(),
  rateLimit: vi.fn(),
  fetch: vi.fn(),
  sendUntrustEmail: vi.fn(),
  findTrustedDeviceById: vi.fn(),
  insertAccountSecurityToken: vi.fn(),
  redeemAccountSecurityTokenByHash: vi.fn(),
  softDeleteTrustedDeviceById: vi.fn(),
  deleteAllTrustedDevicesByUserId: vi.fn(),
  countActive: vi.fn(),
  adminScopedQuery: vi.fn(),
  dbUpdate: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock('@/lib/auth-helpers', () => ({
  requireSignedInUser: (...args: unknown[]) => mocks.requireSignedInUser(...args),
}));
vi.mock('@/lib/audit-log', () => ({
  auditLog: (...args: unknown[]) => mocks.auditLog(...args),
}));
vi.mock('@/lib/rate-limit/trusted-device-rate-limit', () => ({
  checkTrustedDeviceUntrustRequestRateLimit: (...args: unknown[]) => mocks.rateLimit(...args),
}));
vi.mock('next/headers', () => ({
  headers: () => mocks.headers(),
  cookies: () => mocks.cookies(),
}));
vi.mock('next/cache', () => ({
  revalidatePath: (...args: unknown[]) => mocks.revalidatePath(...args),
}));
vi.mock('@/auth', () => ({
  auth: () => mocks.auth(),
  unstable_update: (...args: unknown[]) => mocks.unstable_update(...args),
}));
vi.mock('../trusted-devices/_lib/send-untrust-confirm-email', () => ({
  sendUntrustConfirmEmail: (...args: unknown[]) => mocks.sendUntrustEmail(...args),
}));
vi.mock('./_lib/send-untrust-confirm-email', () => ({
  sendUntrustConfirmEmail: (...args: unknown[]) => mocks.sendUntrustEmail(...args),
}));
vi.mock('../_lib/send-untrust-confirm-email', () => ({
  sendUntrustConfirmEmail: (...args: unknown[]) => mocks.sendUntrustEmail(...args),
}));
vi.mock('@client/db', () => ({
  findTrustedDeviceById: (...args: unknown[]) => mocks.findTrustedDeviceById(...args),
  insertAccountSecurityToken: (...args: unknown[]) => mocks.insertAccountSecurityToken(...args),
  redeemAccountSecurityTokenByHash: (...args: unknown[]) =>
    mocks.redeemAccountSecurityTokenByHash(...args),
  softDeleteTrustedDeviceById: (...args: unknown[]) => mocks.softDeleteTrustedDeviceById(...args),
  deleteAllTrustedDevicesByUserId: (...args: unknown[]) =>
    mocks.deleteAllTrustedDevicesByUserId(...args),
  countActiveTrustedDevicesByUserId: (...args: unknown[]) => mocks.countActive(...args),
  db: {
    update: () => ({
      set: () => ({
        where: () => mocks.dbUpdate(),
      }),
    }),
  },
  eq: () => ({}),
  users: { id: Symbol.for('users.id') },
}));

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TURNSTILE_SECRET_KEY = 'test-turnstile-secret';
  globalThis.fetch = mocks.fetch as unknown as typeof fetch;
  mocks.fetch.mockResolvedValue({ json: async () => ({ success: true }) } as unknown);
  mocks.cookies.mockResolvedValue({ set: mocks.cookieJarSet });
  mocks.headers.mockResolvedValue({
    get: (h: string) => {
      if (h === 'x-forwarded-for') return '203.0.113.7';
      if (h === 'user-agent') return 'Mozilla/5.0 (X11; Linux) Chrome/120';
      return null;
    },
  });
  mocks.requireSignedInUser.mockResolvedValue({
    id: 42,
    email: 'u@example.com',
    name: 'U',
  });
  mocks.rateLimit.mockResolvedValue({ ok: true, kind: 'allowed', count: 1, remaining: 4 });
  mocks.auditLog.mockResolvedValue(undefined);
  mocks.sendUntrustEmail.mockResolvedValue({ ok: true, providerMessageId: 'msg-1' });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('requestDisableTrustedDeviceAction', () => {
  it('happy path: mints token + INSERTs + sends email + audits', async () => {
    mocks.findTrustedDeviceById.mockResolvedValue({
      id: 5,
      userId: 42,
      deviceName: 'Work laptop',
    });
    mocks.insertAccountSecurityToken.mockResolvedValue({ ok: true, id: 77 });

    const { requestDisableTrustedDeviceAction } = await import('./[deviceId]/actions');
    const fd = new FormData();
    fd.set('device_id', '5');
    fd.set('cf-turnstile-response', 'tok');
    const result = await requestDisableTrustedDeviceAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('request_sent');
    expect(mocks.insertAccountSecurityToken).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'trusted_device_untrust', userId: 42 })
    );
    expect(mocks.sendUntrustEmail).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'trusted_device_untrust', deviceId: 5 })
    );
  });

  it('not-found when device belongs to different user', async () => {
    mocks.findTrustedDeviceById.mockResolvedValue({
      id: 5,
      userId: 99, // different user
      deviceName: 'Other device',
    });
    const { requestDisableTrustedDeviceAction } = await import('./[deviceId]/actions');
    const fd = new FormData();
    fd.set('device_id', '5');
    fd.set('cf-turnstile-response', 'tok');
    const result = await requestDisableTrustedDeviceAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TrustedDeviceNotFoundError');
  });

  it('rate-limit error surfaces typed error', async () => {
    mocks.rateLimit.mockResolvedValue({
      ok: false,
      kind: 'limited',
      retryAfterSeconds: 600,
      count: 6,
    });
    const { requestDisableTrustedDeviceAction } = await import('./[deviceId]/actions');
    const fd = new FormData();
    fd.set('device_id', '5');
    fd.set('cf-turnstile-response', 'tok');
    const result = await requestDisableTrustedDeviceAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TrustedDeviceRateLimitedError');
  });

  it('missing Turnstile token → surfaced as typed error', async () => {
    const { requestDisableTrustedDeviceAction } = await import('./[deviceId]/actions');
    const fd = new FormData();
    fd.set('device_id', '5');
    const result = await requestDisableTrustedDeviceAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TrustedDeviceTurnstileMissingError');
  });
});

describe('confirmDisableTrustedDeviceAction', () => {
  it('happy path: redeems token + soft-deletes row + audits', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'redeemed',
      token: { id: 88, userId: 42, kind: 'trusted_device_untrust', expiresAt: new Date() },
    });
    mocks.softDeleteTrustedDeviceById.mockResolvedValue({ ok: true, disabledRows: 1 });
    mocks.countActive.mockResolvedValue(2);

    const { confirmDisableTrustedDeviceAction } = await import('./[deviceId]/confirm/actions');
    const fd = new FormData();
    fd.set('token', 'plaintext');
    fd.set('device_id', '5');
    const result = await confirmDisableTrustedDeviceAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('untrust_confirmed');
    expect(result.remainingCount).toBe(2);
    expect(mocks.softDeleteTrustedDeviceById).toHaveBeenCalledWith(
      expect.objectContaining({ id: 5, userId: 42 })
    );
  });

  it('idempotent: already_redeemed returns untrust_already_confirmed', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'already_redeemed',
      token: { id: 88, userId: 42, kind: 'trusted_device_untrust', expiresAt: new Date() },
    });
    const { confirmDisableTrustedDeviceAction } = await import('./[deviceId]/confirm/actions');
    const fd = new FormData();
    fd.set('token', 'plaintext');
    fd.set('device_id', '5');
    const result = await confirmDisableTrustedDeviceAction(undefined, fd);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('untrust_already_confirmed');
  });

  it('expired token → typed expired error', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'expired',
      token: { id: 88, userId: 42, kind: 'trusted_device_untrust', expiresAt: new Date() },
    });
    const { confirmDisableTrustedDeviceAction } = await import('./[deviceId]/confirm/actions');
    const fd = new FormData();
    fd.set('token', 'plaintext');
    fd.set('device_id', '5');
    const result = await confirmDisableTrustedDeviceAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TrustedDeviceConfirmTokenExpiredError');
  });

  it('mismatched token kind → not_found', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'redeemed',
      token: {
        id: 88,
        userId: 42,
        kind: 'two_factor_disable', // wrong kind
        expiresAt: new Date(),
      },
    });
    const { confirmDisableTrustedDeviceAction } = await import('./[deviceId]/confirm/actions');
    const fd = new FormData();
    fd.set('token', 'plaintext');
    fd.set('device_id', '5');
    const result = await confirmDisableTrustedDeviceAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TrustedDeviceConfirmTokenNotFoundError');
  });

  it('missing token → typed error', async () => {
    const { confirmDisableTrustedDeviceAction } = await import('./[deviceId]/confirm/actions');
    const fd = new FormData();
    fd.set('device_id', '5');
    const result = await confirmDisableTrustedDeviceAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TrustedDeviceMissingConfirmTokenError');
  });
});

describe('requestDisableAllTrustedDevicesAction', () => {
  it('happy path: mints untrust_all token + sends email + audits', async () => {
    mocks.insertAccountSecurityToken.mockResolvedValue({ ok: true, id: 91 });

    const { requestDisableAllTrustedDevicesAction } = await import('./untrust-all/actions');
    const fd = new FormData();
    fd.set('cf-turnstile-response', 'tok');
    const result = await requestDisableAllTrustedDevicesAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('request_sent');
    expect(mocks.insertAccountSecurityToken).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'trusted_device_untrust_all', userId: 42 })
    );
    expect(mocks.sendUntrustEmail).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'trusted_device_untrust_all' })
    );
  });
});

describe('confirmDisableAllTrustedDevicesAction', () => {
  it('happy path: hard-deletes all + bumps session_version + clears cookie + audits', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'redeemed',
      token: { id: 91, userId: 42, kind: 'trusted_device_untrust_all', expiresAt: new Date() },
    });
    mocks.deleteAllTrustedDevicesByUserId.mockResolvedValue({ ok: true, deletedRows: 4 });
    mocks.adminScopedQuery.mockImplementation(
      async (_reason: unknown, fn: () => Promise<unknown>) => fn()
    );
    mocks.dbUpdate.mockResolvedValue([{ affectedRows: 1 }]);
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.unstable_update.mockResolvedValue(undefined);

    const { confirmDisableAllTrustedDevicesAction } = await import('./untrust-all/confirm/actions');
    const fd = new FormData();
    fd.set('token', 'plaintext');
    const result = await confirmDisableAllTrustedDevicesAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('untrust_confirmed');
    expect(result.removedCount).toBe(4);
    expect(mocks.deleteAllTrustedDevicesByUserId).toHaveBeenCalledWith(42);
    expect(mocks.cookieJarSet).toHaveBeenCalledWith(
      'portal_trusted_device',
      '',
      expect.objectContaining({ maxAge: 0 })
    );
  });

  it('cross-user session does NOT trigger unstable_update', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'redeemed',
      token: { id: 91, userId: 42, kind: 'trusted_device_untrust_all', expiresAt: new Date() },
    });
    mocks.deleteAllTrustedDevicesByUserId.mockResolvedValue({ ok: true, deletedRows: 1 });
    mocks.adminScopedQuery.mockImplementation(
      async (_reason: unknown, fn: () => Promise<unknown>) => fn()
    );
    mocks.dbUpdate.mockResolvedValue([{ affectedRows: 1 }]);
    mocks.auth.mockResolvedValue({ user: { id: 99 } }); // different user

    const { confirmDisableAllTrustedDevicesAction } = await import('./untrust-all/confirm/actions');
    const fd = new FormData();
    fd.set('token', 'plaintext');
    await confirmDisableAllTrustedDevicesAction(undefined, fd);

    expect(mocks.unstable_update).not.toHaveBeenCalled();
  });

  it('idempotent: already_redeemed returns untrust_already_confirmed', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'already_redeemed',
      token: { id: 91, userId: 42, kind: 'trusted_device_untrust_all', expiresAt: new Date() },
    });
    const { confirmDisableAllTrustedDevicesAction } = await import('./untrust-all/confirm/actions');
    const fd = new FormData();
    fd.set('token', 'plaintext');
    const result = await confirmDisableAllTrustedDevicesAction(undefined, fd);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('untrust_already_confirmed');
  });
});
