/**
 * apps/web/app/auth/forgot-password/actions.test.ts
 *
 * S256 Path PE-3 — requestCredentialsPasswordResetAction coverage.
 * Cross-cutting axes:
 *   - DORMANCY: flag off ⇒ refuses; NO lookup / NO token / NO email.
 *   - ENUMERATION SAFETY (the load-bearing contract): unknown email,
 *     deleted user, per-IP limited, per-user limited, insert failure,
 *     and email-send failure ALL return the IDENTICAL constant response
 *     object that the happy path returns.
 *   - Token lifecycle: INSERT carries kind='credentials_password_reset'
 *     + requestSource='self_service' + the SHA-256 of the plaintext that
 *     went into the email (mint→hash→link parity).
 *   - Rate-limit silent drops: limited rings mint NO token + send NO
 *     email, surfacing only as security events.
 *   - S88 payload hygiene: no email address / no token plaintext in any
 *     audit or security-event payload.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as SharedModule from '@client/shared';

const mocks = vi.hoisted(() => ({
  isCredentialsLoginEnabled: vi.fn(() => true),
  checkPerIpRateLimit: vi.fn(),
  checkCredentialsPasswordResetRateLimit: vi.fn(),
  findPasswordResetUserByEmail: vi.fn(),
  insertAccountSecurityToken: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  sendSecurityAlert: vi.fn(),
  auditLog: vi.fn(),
  headersGet: vi.fn(),
  loggerInfo: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
  sentryCaptureException: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => mocks.headersGet(n) }),
}));

vi.mock('@sentry/nextjs', () => ({
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
}));

vi.mock('@/lib/audit-log', () => ({
  auditLog: (...args: unknown[]) => mocks.auditLog(...args),
}));

vi.mock('@/lib/security-alerts', () => ({
  sendSecurityAlert: (...args: unknown[]) => mocks.sendSecurityAlert(...args),
}));

vi.mock('@/lib/rate-limit/per-ip', () => ({
  checkPerIpRateLimit: (opts: unknown) => mocks.checkPerIpRateLimit(opts),
}));

vi.mock('@/lib/rate-limit/credentials-password-reset-rate-limit', () => ({
  checkCredentialsPasswordResetRateLimit: (opts: unknown) =>
    mocks.checkCredentialsPasswordResetRateLimit(opts),
}));

vi.mock('@/lib/credentials-auth/credentials-login-flag', () => ({
  isCredentialsLoginEnabled: () => mocks.isCredentialsLoginEnabled(),
}));

vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedModule>();
  return {
    ...actual,
    logger: {
      info: (...args: unknown[]) => mocks.loggerInfo(...args),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
});

vi.mock('@client/db', () => ({
  findPasswordResetUserByEmail: (email: unknown) => mocks.findPasswordResetUserByEmail(email),
  insertAccountSecurityToken: (opts: unknown) => mocks.insertAccountSecurityToken(opts),
}));

vi.mock('./_lib/send-password-reset-email', () => ({
  sendPasswordResetEmail: (opts: unknown) => mocks.sendPasswordResetEmail(opts),
}));

import { requestCredentialsPasswordResetAction } from './actions';
import { PASSWORD_RESET_CONSTANT_RESPONSE } from './_lib/action-types';
import { hashCredentialsPasswordResetToken } from '@client/shared';

const USER = { userId: 42, email: 'legacy@example.com', name: 'Legacy User', deletedAt: null };

function makeFormData(email: string | null): FormData {
  const fd = new FormData();
  if (email !== null) fd.set('email', email);
  return fd;
}

function act(email: string | null) {
  return requestCredentialsPasswordResetAction(undefined, makeFormData(email));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isCredentialsLoginEnabled.mockReturnValue(true);
  mocks.headersGet.mockImplementation((name: string) =>
    name === 'x-forwarded-for' ? '198.51.100.42' : null
  );
  mocks.checkPerIpRateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
  mocks.checkCredentialsPasswordResetRateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
  mocks.findPasswordResetUserByEmail.mockResolvedValue({ ok: true, user: USER });
  mocks.insertAccountSecurityToken.mockResolvedValue({ ok: true, id: 77 });
  mocks.sendPasswordResetEmail.mockResolvedValue({ ok: true, providerMessageId: 'msg-1' });
  mocks.sendSecurityAlert.mockResolvedValue(undefined);
  mocks.auditLog.mockResolvedValue(undefined);
});

describe('dormancy (flag off)', () => {
  it('refuses + touches NOTHING', async () => {
    mocks.isCredentialsLoginEnabled.mockReturnValue(false);

    const result = await act('legacy@example.com');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PasswordResetUnavailableError');
    expect(mocks.checkPerIpRateLimit).not.toHaveBeenCalled();
    expect(mocks.findPasswordResetUserByEmail).not.toHaveBeenCalled();
    expect(mocks.insertAccountSecurityToken).not.toHaveBeenCalled();
    expect(mocks.sendPasswordResetEmail).not.toHaveBeenCalled();
  });
});

describe('enumeration safety — the constant response', () => {
  it('happy path returns the constant response', async () => {
    const result = await act('legacy@example.com');
    expect(result).toEqual(PASSWORD_RESET_CONSTANT_RESPONSE);
  });

  it('unknown email returns the IDENTICAL response + mints NO token + sends NO email', async () => {
    mocks.findPasswordResetUserByEmail.mockResolvedValue({ ok: true, user: null });

    const result = await act('nobody@example.com');

    expect(result).toEqual(PASSWORD_RESET_CONSTANT_RESPONSE);
    expect(mocks.insertAccountSecurityToken).not.toHaveBeenCalled();
    expect(mocks.sendPasswordResetEmail).not.toHaveBeenCalled();
    expect(mocks.auditLog).not.toHaveBeenCalled();
  });

  it('deleted user returns the IDENTICAL response + mints NO token', async () => {
    mocks.findPasswordResetUserByEmail.mockResolvedValue({
      ok: true,
      user: { ...USER, deletedAt: new Date('2026-01-01T00:00:00.000Z') },
    });

    const result = await act('legacy@example.com');

    expect(result).toEqual(PASSWORD_RESET_CONSTANT_RESPONSE);
    expect(mocks.insertAccountSecurityToken).not.toHaveBeenCalled();
    expect(mocks.sendPasswordResetEmail).not.toHaveBeenCalled();
  });

  it('malformed email returns the constant response WITHOUT consuming rate budget', async () => {
    const result = await act('not-an-email');

    expect(result).toEqual(PASSWORD_RESET_CONSTANT_RESPONSE);
    expect(mocks.checkPerIpRateLimit).not.toHaveBeenCalled();
    expect(mocks.findPasswordResetUserByEmail).not.toHaveBeenCalled();
  });

  it('email-send failure STILL returns the constant response (no oracle) + flags', async () => {
    mocks.sendPasswordResetEmail.mockResolvedValue({ ok: false, reason: 'Resend down' });

    const result = await act('legacy@example.com');

    expect(result).toEqual(PASSWORD_RESET_CONSTANT_RESPONSE);
    expect(mocks.sendSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.credentials_password_reset_email_send_failed',
        severity: 'medium',
      })
    );
  });

  it('insert failure returns the constant response + flags + sends NO email', async () => {
    mocks.insertAccountSecurityToken.mockResolvedValue({
      ok: false,
      kind: 'persist_failed',
      error: new Error('boom'),
    });

    const result = await act('legacy@example.com');

    expect(result).toEqual(PASSWORD_RESET_CONSTANT_RESPONSE);
    expect(mocks.sendPasswordResetEmail).not.toHaveBeenCalled();
    expect(mocks.sendSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'auth.credentials_password_reset_persist_failed' })
    );
  });

  it('lookup db-failure fails CLOSED behind the constant response', async () => {
    mocks.findPasswordResetUserByEmail.mockResolvedValue({
      ok: false,
      kind: 'lookup_failed',
      error: new Error('db down'),
    });

    const result = await act('legacy@example.com');

    expect(result).toEqual(PASSWORD_RESET_CONSTANT_RESPONSE);
    expect(mocks.insertAccountSecurityToken).not.toHaveBeenCalled();
  });
});

describe('rate limits — silent drops', () => {
  it('per-IP limited: constant response; NO lookup, NO token, NO email; scope=per_ip event', async () => {
    mocks.checkPerIpRateLimit.mockResolvedValue({
      ok: false,
      kind: 'limited',
      retryAfterSeconds: 1800,
    });

    const result = await act('legacy@example.com');

    expect(result).toEqual(PASSWORD_RESET_CONSTANT_RESPONSE);
    expect(mocks.findPasswordResetUserByEmail).not.toHaveBeenCalled();
    expect(mocks.insertAccountSecurityToken).not.toHaveBeenCalled();
    expect(mocks.sendPasswordResetEmail).not.toHaveBeenCalled();
    expect(mocks.sendSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.credentials_password_reset_rate_limited',
        payload: expect.objectContaining({ scope: 'per_ip' }),
      })
    );
  });

  it('per-user limited: constant response; NO token, NO email; scope=per_user event w/ userId', async () => {
    mocks.checkCredentialsPasswordResetRateLimit.mockResolvedValue({
      ok: false,
      kind: 'limited',
      retryAfterSeconds: 3600,
    });

    const result = await act('legacy@example.com');

    expect(result).toEqual(PASSWORD_RESET_CONSTANT_RESPONSE);
    expect(mocks.insertAccountSecurityToken).not.toHaveBeenCalled();
    expect(mocks.sendPasswordResetEmail).not.toHaveBeenCalled();
    expect(mocks.sendSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ scope: 'per_user' }),
        actorUserId: 42,
      })
    );
  });

  it('per-user budget is keyed by the RESOLVED userId', async () => {
    await act('legacy@example.com');
    expect(mocks.checkCredentialsPasswordResetRateLimit).toHaveBeenCalledWith({ userId: 42 });
  });

  it('fail-open kinds (redis_unconfigured / ip_unavailable) proceed to mint + send', async () => {
    mocks.checkPerIpRateLimit.mockResolvedValue({ ok: true, kind: 'ip_unavailable' });
    mocks.checkCredentialsPasswordResetRateLimit.mockResolvedValue({
      ok: true,
      kind: 'redis_unconfigured',
    });

    const result = await act('legacy@example.com');

    expect(result).toEqual(PASSWORD_RESET_CONSTANT_RESPONSE);
    expect(mocks.insertAccountSecurityToken).toHaveBeenCalledTimes(1);
    expect(mocks.sendPasswordResetEmail).toHaveBeenCalledTimes(1);
  });
});

describe('token lifecycle (happy path)', () => {
  it('INSERTs kind=credentials_password_reset / source=self_service with the SHA-256 of the emailed plaintext + 1h expiry', async () => {
    await act('Legacy@Example.com '); // normalization: trim + lowercase

    expect(mocks.findPasswordResetUserByEmail).toHaveBeenCalledWith('legacy@example.com');

    const insertOpts = mocks.insertAccountSecurityToken.mock.calls[0]?.[0] as {
      hash: string;
      userId: number;
      kind: string;
      requestSource: string;
      requestedIp: string | null;
      issuedAt: Date;
      expiresAt: Date;
    };
    expect(insertOpts.kind).toBe('credentials_password_reset');
    expect(insertOpts.requestSource).toBe('self_service');
    expect(insertOpts.userId).toBe(42);
    expect(insertOpts.requestedIp).toBe('198.51.0.0/16');
    expect(insertOpts.expiresAt.getTime() - insertOpts.issuedAt.getTime()).toBe(60 * 60 * 1000);

    const sendOpts = mocks.sendPasswordResetEmail.mock.calls[0]?.[0] as {
      userId: number;
      userEmail: string;
      resetTokenPlaintext: string;
      expiresAt: Date;
    };
    expect(sendOpts.userEmail).toBe('legacy@example.com');
    // Mint→hash→link parity: the stored hash IS the hash of the emailed
    // plaintext.
    expect(hashCredentialsPasswordResetToken(sendOpts.resetTokenPlaintext)).toBe(insertOpts.hash);
  });

  it('writes the audit row keyed by userId + tokenId', async () => {
    await act('legacy@example.com');

    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'auth.credentials_password_reset.requested',
        actorUserId: 42,
        targetType: 'user',
        targetId: 42,
        payload: expect.objectContaining({ userId: 42, accountSecurityTokenId: 77 }),
      })
    );
  });
});

describe('S88 payload hygiene', () => {
  it('no email address and no token plaintext in ANY audit / security-event payload or log line', async () => {
    // Run the happy path (audit + breadcrumb + logger) AND the send-failure
    // path (security event) so every payload writer is exercised.
    await act('legacy@example.com');
    mocks.sendPasswordResetEmail.mockResolvedValue({ ok: false, reason: 'Resend down' });
    await act('legacy@example.com');

    const plaintexts = mocks.sendPasswordResetEmail.mock.calls.map(
      (c) => (c[0] as { resetTokenPlaintext: string }).resetTokenPlaintext
    );
    expect(plaintexts).toHaveLength(2);

    const payloadDumps = [
      ...mocks.auditLog.mock.calls.map((c) =>
        JSON.stringify((c[0] as { payload: unknown }).payload)
      ),
      ...mocks.sendSecurityAlert.mock.calls.map((c) =>
        JSON.stringify((c[0] as { payload: unknown }).payload)
      ),
      ...mocks.loggerInfo.mock.calls.map((c) => JSON.stringify(c)),
      ...mocks.sentryAddBreadcrumb.mock.calls.map((c) => JSON.stringify(c)),
    ];
    for (const dump of payloadDumps) {
      expect(dump).not.toContain('legacy@example.com');
      for (const plaintext of plaintexts) {
        expect(dump).not.toContain(plaintext);
      }
    }
  });
});
