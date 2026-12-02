/**
 * apps/web/app/account/security/2fa/email-otp/disable/actions.test.ts
 *
 * S113 — requestDisableEmailOtpAction coverage. Asserts:
 *  - Turnstile missing → typed error
 *  - User not enrolled (twoFactorEnabledAt IS NULL) → typed error
 *  - Per-userId rate-limit hit → typed error
 *  - Happy path → INSERT token + send email + audit + return disable_requested
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as SharedModule from '@client/shared';

const mocks = vi.hoisted(() => ({
  requireSignedInUser: vi.fn(),
  auditLog: vi.fn(),
  headersGet: vi.fn(),
  checkForceReauthRateLimit: vi.fn(),
  insertAccountSecurityToken: vi.fn(),
  dbSelectUsers: vi.fn(),
  sendEmailOtpDisableConfirmEmail: vi.fn(),
  fetchTurnstile: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (name: string) => mocks.headersGet(name) }),
}));

vi.mock('@/lib/audit-log', () => ({
  auditLog: (entry: unknown) => mocks.auditLog(entry),
}));

vi.mock('@/lib/auth-helpers', () => ({
  requireSignedInUser: (path: string) => mocks.requireSignedInUser(path),
}));

vi.mock('@/lib/rate-limit/force-reauth-rate-limit', () => ({
  checkForceReauthRateLimit: (opts: unknown) => mocks.checkForceReauthRateLimit(opts),
}));

vi.mock('@sentry/nextjs', () => ({
  addBreadcrumb: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedModule>();
  return {
    ...actual,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
});

vi.mock('@client/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: () => mocks.dbSelectUsers() }),
      }),
    }),
  },
  users: {
    twoFactorEnabledAt: Symbol.for('test:users.twoFactorEnabledAt'),
    id: Symbol.for('test:users.id'),
  },
  insertAccountSecurityToken: (opts: unknown) => mocks.insertAccountSecurityToken(opts),
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
}));

vi.mock('./_lib/send-email-otp-disable-confirm-email', () => ({
  sendEmailOtpDisableConfirmEmail: (opts: unknown) => mocks.sendEmailOtpDisableConfirmEmail(opts),
}));

global.fetch = ((url: string, opts: unknown) => mocks.fetchTurnstile(url, opts)) as typeof fetch;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requireSignedInUser.mockResolvedValue({ id: 42, email: 'u@example.com', name: 'User' });
  mocks.headersGet.mockReturnValue('203.0.113.7');
  mocks.checkForceReauthRateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
  mocks.dbSelectUsers.mockResolvedValue([{ twoFactorEnabledAt: new Date('2026-01-01T00:00:00Z') }]);
  mocks.insertAccountSecurityToken.mockResolvedValue({ ok: true, id: 'tok-1' });
  mocks.sendEmailOtpDisableConfirmEmail.mockResolvedValue({
    ok: true,
    providerMessageId: 'rs-1',
  });
  mocks.fetchTurnstile.mockResolvedValue({
    json: async () => ({ success: true, action: 'email_otp_disable_request' }),
  });
  process.env.TURNSTILE_SECRET_KEY = 'sec';
});

async function loadAction() {
  return await import('./actions');
}

function makeFormData(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}

describe('requestDisableEmailOtpAction', () => {
  it('rejects when Turnstile token is missing', async () => {
    const { requestDisableEmailOtpAction } = await loadAction();
    const fd = makeFormData({});
    const r = await requestDisableEmailOtpAction(undefined, fd);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.name).toBe('EmailOtpTurnstileMissingTokenError');
  });

  it('rejects when user is not 2FA-enrolled', async () => {
    mocks.dbSelectUsers.mockResolvedValueOnce([{ twoFactorEnabledAt: null }]);
    const { requestDisableEmailOtpAction } = await loadAction();
    const fd = makeFormData({ 'cf-turnstile-response': 't' });
    const r = await requestDisableEmailOtpAction(undefined, fd);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.name).toBe('EmailOtpDisableNotEnrolledError');
  });

  it('rejects on rate-limit', async () => {
    mocks.checkForceReauthRateLimit.mockResolvedValueOnce({
      ok: false,
      kind: 'limited',
      retryAfterSeconds: 600,
    });
    const { requestDisableEmailOtpAction } = await loadAction();
    const fd = makeFormData({ 'cf-turnstile-response': 't' });
    const r = await requestDisableEmailOtpAction(undefined, fd);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.name).toBe('EmailOtpRateLimitedError');
  });

  it('happy path — INSERTs email_otp_disable token + sends email + writes audit', async () => {
    const { requestDisableEmailOtpAction } = await loadAction();
    const fd = makeFormData({ 'cf-turnstile-response': 't' });
    const r = await requestDisableEmailOtpAction(undefined, fd);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.kind).toBe('disable_requested');
    expect(mocks.insertAccountSecurityToken).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'email_otp_disable',
        userId: 42,
        requestSource: 'self_service',
      })
    );
    expect(mocks.sendEmailOtpDisableConfirmEmail).toHaveBeenCalled();
    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'user.two_factor.email_otp.disable_requested' })
    );
  });

  it('audit payload EXCLUDES the plaintext confirm token', async () => {
    const { requestDisableEmailOtpAction } = await loadAction();
    const fd = makeFormData({ 'cf-turnstile-response': 't' });
    await requestDisableEmailOtpAction(undefined, fd);
    const auditCall = mocks.auditLog.mock.calls[0]?.[0] as { payload: Record<string, unknown> };
    expect(auditCall).toBeDefined();
    const serialized = JSON.stringify(auditCall);
    // The plaintext token is generated via generateAccountSecurityToken and
    // only flows through sendEmailOtpDisableConfirmEmail's args. The audit
    // payload references the tokenId only.
    const sentArgs = mocks.sendEmailOtpDisableConfirmEmail.mock.calls[0]?.[0] as {
      confirmTokenPlaintext: string;
    };
    expect(sentArgs.confirmTokenPlaintext).toBeTruthy();
    expect(serialized).not.toContain(sentArgs.confirmTokenPlaintext);
  });
});
