/**
 * apps/web/app/account/security/2fa/email-otp/disable/confirm/actions.test.ts
 *
 * S113 — confirmDisableEmailOtpAction coverage. LOAD-BEARING focus:
 *
 *  - NESTED stepped-up authentication: redeemed token + missing/failed
 *    second factor MUST NOT disable. Compromised email alone is insufficient.
 *  - CROSS-MECHANISM-DISABLE-LOOP guarantee: email-OTP itself accepted as a
 *    valid second factor (else email-OTP-only users couldn't self-service
 *    disable).
 *  - Per-IP rate-limit outer ring fires before token redeem.
 *  - Token-kind mismatch is rejected as not-found (no info leak).
 *  - Idempotent already_redeemed branch skips second-factor verify.
 *  - Plaintext-leak guard: audit_log payload JSON MUST NOT contain attempted
 *    email-OTP code OR attempted recovery code plaintext.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as SharedModule from '@client/shared';

const mocks = vi.hoisted(() => ({
  currentVerifiedUserId: vi.fn<() => Promise<number | null>>(),
  authSession: vi.fn(),
  unstableUpdate: vi.fn(),
  auditLog: vi.fn(),
  headersGet: vi.fn(),
  revalidatePath: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
  sentryCaptureException: vi.fn(),
  sentryCaptureMessage: vi.fn(),
  loggerInfo: vi.fn(),
  checkPerIpRateLimit: vi.fn(),
  redeemAccountSecurityTokenByHash: vi.fn(),
  consumeEmailOtpCodeByHash: vi.fn(),
  redeemRecoveryCodeByHash: vi.fn(),
  deleteAllEmailOtpCodesByUserId: vi.fn(),
  deleteUnusedRecoveryCodesByUserId: vi.fn(),
  dbUpdateUsers: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (name: string) => mocks.headersGet(name) }),
}));

vi.mock('next/cache', () => ({
  revalidatePath: (...args: unknown[]) => mocks.revalidatePath(...args),
}));

vi.mock('@/auth', () => ({
  auth: () => mocks.authSession(),
  unstable_update: (payload: unknown) => mocks.unstableUpdate(payload),
}));

vi.mock('@/lib/auth-helpers', () => ({
  currentVerifiedUserId: () => mocks.currentVerifiedUserId(),
}));

vi.mock('@/lib/audit-log', () => ({
  auditLog: (entry: unknown) => mocks.auditLog(entry),
}));

vi.mock('@/lib/rate-limit/per-ip', () => ({
  checkPerIpRateLimit: (opts: unknown) => mocks.checkPerIpRateLimit(opts),
}));

vi.mock('@sentry/nextjs', () => ({
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
  captureMessage: (...args: unknown[]) => mocks.sentryCaptureMessage(...args),
}));

vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedModule>();
  return {
    ...actual,
    adminScopedQuery: <T>(_reason: unknown, fn: () => Promise<T>) => fn(),
    logger: {
      info: (...args: unknown[]) => mocks.loggerInfo(...args),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
});

vi.mock('@client/db', () => ({
  db: {
    update: () => ({
      set: () => ({
        where: () => mocks.dbUpdateUsers(),
      }),
    }),
  },
  users: {
    id: Symbol.for('test:users.id'),
    twoFactorEnabledAt: Symbol.for('test:users.twoFactorEnabledAt'),
    sessionVersionBumpedAt: Symbol.for('test:users.sessionVersionBumpedAt'),
    updatedAt: Symbol.for('test:users.updatedAt'),
  },
  redeemAccountSecurityTokenByHash: (opts: unknown) => mocks.redeemAccountSecurityTokenByHash(opts),
  consumeEmailOtpCodeByHash: (opts: unknown) => mocks.consumeEmailOtpCodeByHash(opts),
  redeemRecoveryCodeByHash: (opts: unknown) => mocks.redeemRecoveryCodeByHash(opts),
  deleteAllEmailOtpCodesByUserId: (id: unknown) => mocks.deleteAllEmailOtpCodesByUserId(id),
  deleteUnusedRecoveryCodesByUserId: (id: unknown) => mocks.deleteUnusedRecoveryCodesByUserId(id),
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
}));

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.headersGet.mockReturnValue('203.0.113.7');
  mocks.checkPerIpRateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
  mocks.currentVerifiedUserId.mockResolvedValue(42);
  mocks.authSession.mockResolvedValue({ user: { id: '42' } });
  mocks.unstableUpdate.mockResolvedValue(undefined);
  mocks.deleteAllEmailOtpCodesByUserId.mockResolvedValue({ ok: true, deletedRows: 3 });
  mocks.deleteUnusedRecoveryCodesByUserId.mockResolvedValue({ ok: true, deletedRows: 7 });
  mocks.dbUpdateUsers.mockResolvedValue(undefined);
});

async function loadAction() {
  return await import('./actions');
}

function makeFormData(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}

const VALID_TOKEN = 'tok-plaintext-1234567890abcdef';

describe('confirmDisableEmailOtpAction', () => {
  it('rejects when token is missing', async () => {
    const { confirmDisableEmailOtpAction } = await loadAction();
    const r = await confirmDisableEmailOtpAction(undefined, makeFormData({}));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.name).toBe('EmailOtpDisableMissingConfirmTokenError');
  });

  it('per-IP rate-limit fires BEFORE token redeem', async () => {
    mocks.checkPerIpRateLimit.mockResolvedValueOnce({
      ok: false,
      kind: 'limited',
      retryAfterSeconds: 600,
    });
    const { confirmDisableEmailOtpAction } = await loadAction();
    const r = await confirmDisableEmailOtpAction(undefined, makeFormData({ token: VALID_TOKEN }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.name).toBe('EmailOtpDisablePerIpRateLimitedError');
    expect(mocks.redeemAccountSecurityTokenByHash).not.toHaveBeenCalled();
  });

  it('token not_found → typed error', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValueOnce({ kind: 'not_found' });
    const { confirmDisableEmailOtpAction } = await loadAction();
    const r = await confirmDisableEmailOtpAction(undefined, makeFormData({ token: VALID_TOKEN }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.name).toBe('EmailOtpDisableConfirmTokenNotFoundError');
  });

  it('LOAD-BEARING: no verified session → not_found, token left unredeemed', async () => {
    mocks.currentVerifiedUserId.mockResolvedValueOnce(null);
    const { confirmDisableEmailOtpAction } = await loadAction();
    const r = await confirmDisableEmailOtpAction(
      undefined,
      makeFormData({ token: VALID_TOKEN, mode: 'email_otp', code: '123456' })
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.name).toBe('EmailOtpDisableConfirmTokenNotFoundError');
    expect(mocks.redeemAccountSecurityTokenByHash).not.toHaveBeenCalled();
  });

  it('LOAD-BEARING: token owned by a different user than the session → not_found, nothing disabled', async () => {
    mocks.currentVerifiedUserId.mockResolvedValueOnce(7);
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValueOnce({
      kind: 'ok',
      token: { id: 'tok-1', userId: 42, kind: 'email_otp_disable', expiresAt: new Date() },
    });
    const { confirmDisableEmailOtpAction } = await loadAction();
    const r = await confirmDisableEmailOtpAction(
      undefined,
      makeFormData({ token: VALID_TOKEN, mode: 'email_otp', code: '123456' })
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.name).toBe('EmailOtpDisableConfirmTokenNotFoundError');
    expect(mocks.dbUpdateUsers).not.toHaveBeenCalled();
  });

  it('token wrong kind (cross-enum-reject) → surfaced as not_found, no info leak', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValueOnce({
      kind: 'redeemed',
      token: { id: 'tok-1', userId: 42, kind: 'two_factor_disable', expiresAt: new Date() },
    });
    const { confirmDisableEmailOtpAction } = await loadAction();
    const r = await confirmDisableEmailOtpAction(
      undefined,
      makeFormData({ token: VALID_TOKEN, mode: 'email_otp', code: '123456' })
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.name).toBe('EmailOtpDisableConfirmTokenNotFoundError');
  });

  it('already_redeemed → idempotent disable_already_confirmed (skips second-factor verify)', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValueOnce({
      kind: 'already_redeemed',
      token: { id: 'tok-1', userId: 42, kind: 'email_otp_disable', expiresAt: new Date() },
    });
    const { confirmDisableEmailOtpAction } = await loadAction();
    const r = await confirmDisableEmailOtpAction(undefined, makeFormData({ token: VALID_TOKEN }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.kind).toBe('disable_already_confirmed');
    expect(mocks.consumeEmailOtpCodeByHash).not.toHaveBeenCalled();
    expect(mocks.deleteAllEmailOtpCodesByUserId).not.toHaveBeenCalled();
  });

  it('second-factor email_otp: consume fails (not_found) → typed error + audit row + NO disable cascade', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValueOnce({
      kind: 'redeemed',
      token: { id: 'tok-1', userId: 42, kind: 'email_otp_disable', expiresAt: new Date() },
    });
    mocks.consumeEmailOtpCodeByHash.mockResolvedValueOnce({ kind: 'not_found' });
    const { confirmDisableEmailOtpAction } = await loadAction();
    const r = await confirmDisableEmailOtpAction(
      undefined,
      makeFormData({ token: VALID_TOKEN, mode: 'email_otp', code: '999999' })
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.name).toBe('EmailOtpDisableSecondFactorVerifyFailedError');
    expect(mocks.deleteAllEmailOtpCodesByUserId).not.toHaveBeenCalled();
    expect(mocks.dbUpdateUsers).not.toHaveBeenCalled();
    const auditTypes = mocks.auditLog.mock.calls.map(
      (c) => (c[0] as { actionType: string }).actionType
    );
    expect(auditTypes).toContain('user.two_factor.email_otp.disable_second_factor_failed');
  });

  it('happy path email_otp: redeems token + consumes code + runs cascade + flips + bumps', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValueOnce({
      kind: 'redeemed',
      token: { id: 'tok-1', userId: 42, kind: 'email_otp_disable', expiresAt: new Date() },
    });
    mocks.consumeEmailOtpCodeByHash.mockResolvedValueOnce({
      kind: 'ok',
      code: { id: 100 },
    });
    const { confirmDisableEmailOtpAction } = await loadAction();
    const r = await confirmDisableEmailOtpAction(
      undefined,
      makeFormData({ token: VALID_TOKEN, mode: 'email_otp', code: '123456' })
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    if (r.kind !== 'disable_confirmed') throw new Error('expected disable_confirmed');
    expect(r.disableMethod).toBe('email_otp');
    expect(mocks.deleteAllEmailOtpCodesByUserId).toHaveBeenCalledWith(42);
    expect(mocks.deleteUnusedRecoveryCodesByUserId).toHaveBeenCalledWith(42);
    expect(mocks.dbUpdateUsers).toHaveBeenCalled();
    // This device survives the bump through a server-proven authTime renewal.
    expect(mocks.unstableUpdate).toHaveBeenCalledWith({
      renewAuthTime: true,
      sessionUpdateProof: expect.stringMatching(/^42\./),
    });
    const auditTypes = mocks.auditLog.mock.calls.map(
      (c) => (c[0] as { actionType: string }).actionType
    );
    expect(auditTypes).toContain('user.two_factor.email_otp.disable_confirmed');
  });

  it('happy path recovery_code: redeems token + redeems code + runs cascade', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValueOnce({
      kind: 'redeemed',
      token: { id: 'tok-1', userId: 42, kind: 'email_otp_disable', expiresAt: new Date() },
    });
    mocks.redeemRecoveryCodeByHash.mockResolvedValueOnce({
      kind: 'redeemed',
      code: { id: 200, userId: 42 },
    });
    const { confirmDisableEmailOtpAction } = await loadAction();
    const r = await confirmDisableEmailOtpAction(
      undefined,
      makeFormData({
        token: VALID_TOKEN,
        mode: 'recovery_code',
        recovery_code: 'AAAA-BBBB-CCCC',
      })
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    if (r.kind !== 'disable_confirmed') throw new Error('expected disable_confirmed');
    expect(r.disableMethod).toBe('recovery_code');
    expect(mocks.deleteAllEmailOtpCodesByUserId).toHaveBeenCalledWith(42);
  });

  it('plaintext-leak guard: audit_log payload JSON does NOT contain attempted code values', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValueOnce({
      kind: 'redeemed',
      token: { id: 'tok-1', userId: 42, kind: 'email_otp_disable', expiresAt: new Date() },
    });
    mocks.consumeEmailOtpCodeByHash.mockResolvedValueOnce({ kind: 'not_found' });
    const { confirmDisableEmailOtpAction } = await loadAction();
    const attemptedCode = '654321';
    await confirmDisableEmailOtpAction(
      undefined,
      makeFormData({ token: VALID_TOKEN, mode: 'email_otp', code: attemptedCode })
    );
    const allPayloads = JSON.stringify(mocks.auditLog.mock.calls);
    expect(allPayloads).not.toContain(attemptedCode);
  });
});
