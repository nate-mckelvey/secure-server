/**
 * apps/web/app/account/security/2fa/email-otp/actions.test.ts
 *
 * S112 — enrollment Server Action cross-cutting unit tests. LOAD-BEARING
 * plaintext-leak guard: the 6-digit OTP plaintext + recovery code plaintexts
 * MUST NEVER appear in audit_log payload JSON serialization.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireSignedInUser: vi.fn(),
  auditLog: vi.fn(),
  insertEmailOtpCode: vi.fn(),
  consumeEmailOtpCodeByHash: vi.fn(),
  insertRecoveryCodeBatch: vi.fn(),
  dbSelect: vi.fn(),
  dbUpdate: vi.fn(),
  checkEnrollSendRateLimit: vi.fn(),
  checkEnrollVerifyRateLimit: vi.fn(),
  fetchTurnstile: vi.fn(),
  sendEmailOtpCode: vi.fn(),
  loggerInfo: vi.fn(),
  sentryCaptureException: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: () => ({ get: () => '203.0.113.7' }),
}));

vi.mock('@/lib/auth-helpers', () => ({
  requireSignedInUser: (...args: unknown[]) => mocks.requireSignedInUser(...args),
}));

vi.mock('@/lib/audit-log', () => ({
  auditLog: (entry: unknown) => mocks.auditLog(entry),
}));

vi.mock('@/lib/rate-limit/email-otp-rate-limit', () => ({
  checkEmailOtpEnrollSendRateLimit: (opts: unknown) => mocks.checkEnrollSendRateLimit(opts),
  checkEmailOtpEnrollVerifyRateLimit: (opts: unknown) => mocks.checkEnrollVerifyRateLimit(opts),
}));

vi.mock('@client/db', async () => {
  const real = await vi.importActual<Record<string, unknown>>('@client/db');
  return {
    ...real,
    insertEmailOtpCode: (opts: unknown) => mocks.insertEmailOtpCode(opts),
    consumeEmailOtpCodeByHash: (opts: unknown) => mocks.consumeEmailOtpCodeByHash(opts),
    insertRecoveryCodeBatch: (opts: unknown) => mocks.insertRecoveryCodeBatch(opts),
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: () => mocks.dbSelect(),
          }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => mocks.dbUpdate(),
        }),
      }),
    },
  };
});

vi.mock('./_lib/send-email-otp-code', () => ({
  sendEmailOtpCode: (opts: unknown) => mocks.sendEmailOtpCode(opts),
}));

vi.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
}));

const originalFetch = global.fetch;
beforeEach(() => {
  vi.clearAllMocks();
  process.env.TURNSTILE_SECRET_KEY = 'test-secret';
  mocks.requireSignedInUser.mockResolvedValue({
    id: 42,
    email: 'user@example.com',
    name: 'Test User',
    role: 'client_user',
  });
  mocks.fetchTurnstile.mockResolvedValue({
    success: true,
    action: 'email_otp_enroll',
  });
  mocks.checkEnrollSendRateLimit.mockResolvedValue({
    ok: true,
    kind: 'allowed',
    count: 1,
    remaining: 2,
  });
  mocks.checkEnrollVerifyRateLimit.mockResolvedValue({
    ok: true,
    kind: 'allowed',
    count: 1,
    remaining: 4,
  });
  mocks.dbSelect.mockResolvedValue([{ twoFactorEnabledAt: null }]);
  mocks.dbUpdate.mockResolvedValue([{ affectedRows: 1 }]);
  mocks.insertEmailOtpCode.mockResolvedValue({ ok: true, id: 101 });
  mocks.consumeEmailOtpCodeByHash.mockResolvedValue({
    kind: 'ok',
    code: {
      id: 101,
      userId: 42,
      codeHash: 'h',
      sentToEmail: 'user@example.com',
      generationBatchId: 'b',
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
      consumedIp: null,
      createdAt: new Date(),
    },
  });
  mocks.insertRecoveryCodeBatch.mockResolvedValue({ ok: true, insertedRows: 10 });
  mocks.sendEmailOtpCode.mockResolvedValue({ ok: true, providerMessageId: 'msg_1' });

  global.fetch = vi.fn(async () => ({
    json: async () => mocks.fetchTurnstile(),
  })) as unknown as typeof fetch;
});

afterAll(() => {
  global.fetch = originalFetch;
});

describe('enrollEmailOtpAction — happy path', () => {
  it('mints code + INSERTs pending row + sends email + returns metadata', async () => {
    const { enrollEmailOtpAction } = await import('./actions');

    const fd = new FormData();
    fd.set('cf-turnstile-response', 'tt-token');
    const result = await enrollEmailOtpAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('email_otp_sent');
    if (result.kind !== 'email_otp_sent') return;
    expect(result.sentToEmail).toBe('user@example.com');
    expect(typeof result.expiresAt).toBe('string');

    expect(mocks.insertEmailOtpCode).toHaveBeenCalledTimes(1);
    expect(mocks.sendEmailOtpCode).toHaveBeenCalledTimes(1);

    // The plaintext code passes through send-email but is NEVER persisted to
    // DB or audit_log.
    const sendCall = mocks.sendEmailOtpCode.mock.calls[0]![0] as { code: string };
    expect(sendCall.code).toMatch(/^[0-9]{6}$/);

    // audit_log payload for enroll_code_sent must NOT contain the plaintext.
    for (const call of mocks.auditLog.mock.calls) {
      const payloadStr = JSON.stringify(call[0]);
      expect(payloadStr).not.toContain(sendCall.code);
    }
  });

  it('rejects when Turnstile token is missing', async () => {
    const { enrollEmailOtpAction } = await import('./actions');
    const fd = new FormData();
    const result = await enrollEmailOtpAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('EmailOtpTurnstileMissingTokenError');
  });

  it('rejects when user is already 2FA-enrolled', async () => {
    mocks.dbSelect.mockResolvedValueOnce([{ twoFactorEnabledAt: new Date() }]);
    const { enrollEmailOtpAction } = await import('./actions');
    const fd = new FormData();
    fd.set('cf-turnstile-response', 'tt-token');
    const result = await enrollEmailOtpAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('EmailOtpAlreadyEnrolledError');
  });

  it('surfaces rate-limit error when send rate-limit fires', async () => {
    mocks.checkEnrollSendRateLimit.mockResolvedValueOnce({
      ok: false,
      kind: 'limited',
      retryAfterSeconds: 600,
    });
    const { enrollEmailOtpAction } = await import('./actions');
    const fd = new FormData();
    fd.set('cf-turnstile-response', 'tt-token');
    const result = await enrollEmailOtpAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('EmailOtpRateLimitedError');
  });
});

describe('verifyEmailOtpEnrollmentAction — plaintext leak guards', () => {
  it('audit_log payload does NOT contain plaintext OTP code OR plaintext recovery codes', async () => {
    mocks.fetchTurnstile.mockResolvedValue({
      success: true,
      action: 'email_otp_enroll_verify',
    });
    const { verifyEmailOtpEnrollmentAction } = await import('./actions');

    const fd = new FormData();
    fd.set('cf-turnstile-response', 'tt-token');
    const PLAINTEXT_CODE = '123456';
    fd.set('code', PLAINTEXT_CODE);

    const result = await verifyEmailOtpEnrollmentAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'enrollment_verified') {
      throw new Error(`expected enrollment_verified, got ${JSON.stringify(result)}`);
    }
    expect(result.recoveryCodes).toHaveLength(10);

    // Walk every audit call. Assert neither the plaintext OTP code NOR any
    // recovery code plaintext leaks.
    for (const call of mocks.auditLog.mock.calls) {
      const payloadStr = JSON.stringify(call[0]);
      expect(payloadStr).not.toContain(PLAINTEXT_CODE);
      for (const recoveryCode of result.recoveryCodes) {
        expect(payloadStr).not.toContain(recoveryCode);
      }
    }
  });

  it('rejects invalid (non-6-digit) code shape', async () => {
    mocks.fetchTurnstile.mockResolvedValue({
      success: true,
      action: 'email_otp_enroll_verify',
    });
    const { verifyEmailOtpEnrollmentAction } = await import('./actions');
    const fd = new FormData();
    fd.set('cf-turnstile-response', 'tt-token');
    fd.set('code', 'abcdef'); // alpha — not 6 digits
    const result = await verifyEmailOtpEnrollmentAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('EmailOtpInvalidCodeError');
  });

  it('surfaces expired-code error when consume returns expired', async () => {
    const expiresAt = new Date(Date.now() - 60_000);
    mocks.consumeEmailOtpCodeByHash.mockResolvedValueOnce({
      kind: 'expired',
      code: {
        id: 101,
        userId: 42,
        codeHash: 'h',
        sentToEmail: 'user@example.com',
        generationBatchId: 'b',
        expiresAt,
        consumedAt: null,
        consumedIp: null,
        createdAt: new Date(),
      },
      expiresAt,
    });
    mocks.fetchTurnstile.mockResolvedValue({
      success: true,
      action: 'email_otp_enroll_verify',
    });
    const { verifyEmailOtpEnrollmentAction } = await import('./actions');
    const fd = new FormData();
    fd.set('cf-turnstile-response', 'tt-token');
    fd.set('code', '123456');
    const result = await verifyEmailOtpEnrollmentAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('EmailOtpExpiredCodeError');
  });

  it('surfaces already-consumed error', async () => {
    const previousConsumedAt = new Date(Date.now() - 5_000);
    mocks.consumeEmailOtpCodeByHash.mockResolvedValueOnce({
      kind: 'already_consumed',
      code: {
        id: 101,
        userId: 42,
        codeHash: 'h',
        sentToEmail: 'user@example.com',
        generationBatchId: 'b',
        expiresAt: new Date(Date.now() + 60_000),
        consumedAt: previousConsumedAt,
        consumedIp: null,
        createdAt: new Date(),
      },
      previousConsumedAt,
    });
    mocks.fetchTurnstile.mockResolvedValue({
      success: true,
      action: 'email_otp_enroll_verify',
    });
    const { verifyEmailOtpEnrollmentAction } = await import('./actions');
    const fd = new FormData();
    fd.set('cf-turnstile-response', 'tt-token');
    fd.set('code', '123456');
    const result = await verifyEmailOtpEnrollmentAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('EmailOtpAlreadyConsumedError');
  });
});
