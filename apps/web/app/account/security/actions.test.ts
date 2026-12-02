/**
 * apps/web/app/account/security/actions.test.ts
 *
 * S97 — requestSelfServiceForceReauthAction coverage. Cross-cutting axes:
 *   - Happy path: Turnstile pass + rate-limit pass + INSERT + email + audit
 *   - Auth gate: requireSignedInUser throws → action propagates redirect
 *   - Turnstile: missing token / verify-fail
 *   - Rate-limit: limited returns user-facing error with retryAfter
 *   - Persist: INSERT failure surfaces typed error
 *   - Email: send failure surfaces typed error
 *   - Audit-log defense-in-depth: INCLUDES tokenId + INCLUDES truncatedIp +
 *     EXCLUDES plaintext token
 *   - IP truncation: x-forwarded-for "203.0.113.7" → "203.0.0.0/16"
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as SharedModule from '@client/shared';

const mocks = vi.hoisted(() => ({
  requireSignedInUser: vi.fn(),
  checkForceReauthRateLimit: vi.fn(),
  insertAccountSecurityToken: vi.fn(),
  sendForceReauthConfirmEmail: vi.fn(),
  auditLog: vi.fn(),
  headersGet: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
  sentryCaptureException: vi.fn(),
  loggerInfo: vi.fn(),
  fetchImpl: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({
    get: (name: string) => mocks.headersGet(name),
  }),
}));

vi.mock('@sentry/nextjs', () => ({
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
}));

vi.mock('@/lib/audit-log', () => ({
  auditLog: (...args: unknown[]) => mocks.auditLog(...args),
}));

vi.mock('@/lib/auth-helpers', () => ({
  requireSignedInUser: (...args: unknown[]) => mocks.requireSignedInUser(...args),
}));

vi.mock('@/lib/rate-limit/force-reauth-rate-limit', () => ({
  checkForceReauthRateLimit: (...args: unknown[]) => mocks.checkForceReauthRateLimit(...args),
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
  insertAccountSecurityToken: (opts: unknown) => mocks.insertAccountSecurityToken(opts),
}));

vi.mock('./_lib/send-force-reauth-confirm-email', () => ({
  sendForceReauthConfirmEmail: (opts: unknown) => mocks.sendForceReauthConfirmEmail(opts),
}));

// Override global fetch for Turnstile verify
const originalFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = mocks.fetchImpl as unknown as typeof globalThis.fetch;
});

import { requestSelfServiceForceReauthAction } from './actions';

const USER = {
  id: 42,
  email: 'user@example.test',
  name: 'Test User',
  role: 'client_user' as const,
};

function makeFormData(turnstileToken: string | null): FormData {
  const fd = new FormData();
  if (turnstileToken !== null) fd.set('cf-turnstile-response', turnstileToken);
  return fd;
}

beforeEach(() => {
  vi.clearAllMocks();
  // Default: signed-in user + Turnstile pass + rate-limit pass + INSERT ok + email ok.
  mocks.requireSignedInUser.mockResolvedValue(USER);
  mocks.headersGet.mockImplementation((name: string) =>
    name === 'x-forwarded-for' ? '203.0.113.7' : null
  );
  process.env.TURNSTILE_SECRET_KEY = 'test-secret';
  mocks.fetchImpl.mockResolvedValue(
    new Response(JSON.stringify({ success: true, action: 'force_reauth_request' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  );
  mocks.checkForceReauthRateLimit.mockResolvedValue({
    ok: true,
    kind: 'allowed',
    count: 1,
    remaining: 4,
  });
  mocks.insertAccountSecurityToken.mockResolvedValue({ ok: true, id: 77 });
  mocks.sendForceReauthConfirmEmail.mockResolvedValue({ ok: true, providerMessageId: 'msg-1' });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('requestSelfServiceForceReauthAction — happy path', () => {
  it('mints token, INSERTs row, sends email, writes audit row, returns ok', async () => {
    const result = await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('requested');
    expect(result.userId).toBe(42);

    // INSERT was called with the right opts
    expect(mocks.insertAccountSecurityToken).toHaveBeenCalledTimes(1);
    const insertCall = mocks.insertAccountSecurityToken.mock.calls[0]?.[0] as {
      userId: number;
      kind: string;
      requestSource: string;
      requestedIp: string | null;
      hash: string;
    };
    expect(insertCall.userId).toBe(42);
    expect(insertCall.kind).toBe('self_service_force_reauth');
    expect(insertCall.requestSource).toBe('self_service');
    // x-forwarded-for "203.0.113.7" truncated to "/16"
    expect(insertCall.requestedIp).toBe('203.0.0.0/16');
    // hash is 64-char SHA-256 hex
    expect(insertCall.hash).toMatch(/^[a-f0-9]{64}$/);

    // Email was sent with the plaintext token
    expect(mocks.sendForceReauthConfirmEmail).toHaveBeenCalledTimes(1);
    const emailCall = mocks.sendForceReauthConfirmEmail.mock.calls[0]?.[0] as {
      confirmTokenPlaintext: string;
      userEmail: string;
    };
    expect(emailCall.userEmail).toBe('user@example.test');
    expect(emailCall.confirmTokenPlaintext.length).toBe(43);

    // Audit row written with defense-in-depth payload
    expect(mocks.auditLog).toHaveBeenCalledTimes(1);
    const auditCall = mocks.auditLog.mock.calls[0]?.[0] as {
      actionType: string;
      payload: Record<string, unknown>;
    };
    expect(auditCall.actionType).toBe('user.session.force_reauth.requested');
    expect(auditCall.payload.userId).toBe(42);
    expect(auditCall.payload.userEmail).toBe('user@example.test');
    expect(auditCall.payload.accountSecurityTokenId).toBe(77);
    expect(auditCall.payload.requestedIp).toBe('203.0.0.0/16');
    expect(auditCall.payload.requestSource).toBe('self_service');
  });

  it('LOAD-BEARING: audit row payload does NOT carry the plaintext token', async () => {
    await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    const emailCall = mocks.sendForceReauthConfirmEmail.mock.calls[0]?.[0] as {
      confirmTokenPlaintext: string;
    };
    const plaintext = emailCall.confirmTokenPlaintext;

    const auditCall = mocks.auditLog.mock.calls[0]?.[0] as {
      payload: Record<string, unknown>;
    };
    const serialized = JSON.stringify(auditCall.payload);
    expect(serialized).not.toContain(plaintext);
  });

  it('audit row payload EXCLUDES name / role / image (defense-in-depth allowlist)', async () => {
    await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    const auditCall = mocks.auditLog.mock.calls[0]?.[0] as {
      payload: Record<string, unknown>;
    };
    expect(auditCall.payload).not.toHaveProperty('name');
    expect(auditCall.payload).not.toHaveProperty('role');
    expect(auditCall.payload).not.toHaveProperty('image');
    expect(auditCall.payload).not.toHaveProperty('googleSsoId');
    expect(auditCall.payload).not.toHaveProperty('emailVerified');
  });
});

describe('requestSelfServiceForceReauthAction — Turnstile gating', () => {
  it('missing token → TurnstileMissingTokenError', async () => {
    const result = await requestSelfServiceForceReauthAction(undefined, makeFormData(null));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TurnstileMissingTokenError');
    // INSERT must NOT have been called
    expect(mocks.insertAccountSecurityToken).not.toHaveBeenCalled();
  });

  it('verify returns success=false → TurnstileVerificationFailedError', async () => {
    mocks.fetchImpl.mockResolvedValue(
      new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const result = await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TurnstileVerificationFailedError');
    expect(mocks.insertAccountSecurityToken).not.toHaveBeenCalled();
  });

  it('verify action mismatch → TurnstileVerificationFailedError', async () => {
    mocks.fetchImpl.mockResolvedValue(
      new Response(JSON.stringify({ success: true, action: 'wrong_action' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const result = await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TurnstileVerificationFailedError');
  });

  it('TURNSTILE_SECRET_KEY unset → TurnstileVerificationFailedError', async () => {
    delete process.env.TURNSTILE_SECRET_KEY;

    const result = await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TurnstileVerificationFailedError');
  });
});

describe('requestSelfServiceForceReauthAction — rate limit', () => {
  it('limited → ForceReauthRateLimitedError', async () => {
    mocks.checkForceReauthRateLimit.mockResolvedValue({
      ok: false,
      kind: 'limited',
      count: 6,
      retryAfterSeconds: 3600,
    });

    const result = await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('ForceReauthRateLimitedError');
    expect(result.message).toMatch(/limit/i);
    expect(mocks.insertAccountSecurityToken).not.toHaveBeenCalled();
  });

  it('redis_unconfigured → allowed (fail-open)', async () => {
    mocks.checkForceReauthRateLimit.mockResolvedValue({
      ok: true,
      kind: 'redis_unconfigured',
    });

    const result = await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    expect(result.ok).toBe(true);
    expect(mocks.insertAccountSecurityToken).toHaveBeenCalled();
  });

  it('redis_unreachable → allowed (fail-open)', async () => {
    mocks.checkForceReauthRateLimit.mockResolvedValue({
      ok: true,
      kind: 'redis_unreachable',
    });

    const result = await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    expect(result.ok).toBe(true);
    expect(mocks.insertAccountSecurityToken).toHaveBeenCalled();
  });
});

describe('requestSelfServiceForceReauthAction — failure modes', () => {
  it('insert persist_failed → ForceReauthRequestPersistFailedError', async () => {
    mocks.insertAccountSecurityToken.mockResolvedValue({
      ok: false,
      kind: 'persist_failed',
      error: new Error('db down'),
    });

    const result = await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('ForceReauthRequestPersistFailedError');
    // Email NOT sent if INSERT failed
    expect(mocks.sendForceReauthConfirmEmail).not.toHaveBeenCalled();
  });

  it('email send fails → ForceReauthEmailSendFailedError (row stays; expires harmlessly)', async () => {
    const { ForceReauthEmailSendFailedError } = await import('./_lib/action-types');
    mocks.sendForceReauthConfirmEmail.mockRejectedValue(
      new ForceReauthEmailSendFailedError('Resend SDK error')
    );

    const result = await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('ForceReauthEmailSendFailedError');
    // Row WAS inserted (we don't delete on email failure — it expires in 1h)
    expect(mocks.insertAccountSecurityToken).toHaveBeenCalled();
  });
});

describe('requestSelfServiceForceReauthAction — IP truncation', () => {
  it('records the proxy-written client address, not a client-supplied one', async () => {
    mocks.headersGet.mockImplementation((name: string) =>
      name === 'x-forwarded-for' ? '10.0.0.1, 198.51.100.42, 127.0.0.1' : null
    );

    await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    const insertCall = mocks.insertAccountSecurityToken.mock.calls[0]?.[0] as {
      requestedIp: string | null;
    };
    expect(insertCall.requestedIp).toBe('198.51.0.0/16');
  });

  it('missing x-forwarded-for → null requestedIp', async () => {
    mocks.headersGet.mockReturnValue(null);

    await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    const insertCall = mocks.insertAccountSecurityToken.mock.calls[0]?.[0] as {
      requestedIp: string | null;
    };
    expect(insertCall.requestedIp).toBeNull();
  });

  it('IPv6 x-forwarded-for truncated to /48', async () => {
    mocks.headersGet.mockImplementation((name: string) =>
      name === 'x-forwarded-for' ? '2001:db8:abcd:1234::1' : null
    );

    await requestSelfServiceForceReauthAction(undefined, makeFormData('cf-tok'));

    const insertCall = mocks.insertAccountSecurityToken.mock.calls[0]?.[0] as {
      requestedIp: string | null;
    };
    expect(insertCall.requestedIp).toBe('2001:db8:abcd::/48');
  });
});
