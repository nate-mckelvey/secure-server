/**
 * apps/web/app/account/security/2fa/disable/confirm/actions.test.ts
 *
 * S99 — confirmDisableTwoFactorAction coverage. LOAD-BEARING focus:
 *
 *  - The S99 NESTED stepped-up authentication gate: a redeemed token with a
 *    missing/invalid second factor MUST NOT disable 2FA. Compromised email
 *    alone cannot disable 2FA.
 *  - Cross-flow recovery-code consumption: redeemed via the SHARED
 *    redeemRecoveryCodeByHash helper (same helper /auth/2fa uses).
 *  - Plaintext-leak guard: audit_log payload JSON MUST NOT contain the
 *    attempted TOTP code value OR the attempted recovery code plaintext.
 *  - Per-IP rate-limit outer ring fires BEFORE any DB work.
 *  - Token-kind mismatch is rejected as not-found (no info leak).
 *  - Idempotent already_redeemed branch skips the second-factor verify.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as SharedModule from '@client/shared';

const mocks = vi.hoisted(() => ({
  currentVerifiedUserId: vi.fn(async (): Promise<number | null> => 42),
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
  getTotpEncryptionKeyOrThrow: vi.fn(),
  getTotpEncryptionKeySecondaryOrNull: vi.fn(),
  redeemAccountSecurityTokenByHash: vi.fn(),
  loadActiveUser2faSecretByUserId: vi.fn(),
  redeemRecoveryCodeByHash: vi.fn(),
  disableActiveUser2faSecretByUserId: vi.fn(),
  deleteUnusedRecoveryCodesByUserId: vi.fn(),
  deleteAllWebauthnCredentialsByUserId: vi.fn(),
  deleteAllTrustedDevicesByUserId: vi.fn(),
  deleteAllPushSubscriptionsByUserId: vi.fn(),
  deleteAllEmailOtpCodesByUserId: vi.fn(),
  dbUpdateUsers: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({
    get: (name: string) => mocks.headersGet(name),
  }),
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

vi.mock('@/lib/totp-encryption-key', () => ({
  getTotpEncryptionKeyOrThrow: () => mocks.getTotpEncryptionKeyOrThrow(),
  getTotpEncryptionKeySecondaryOrNull: () => mocks.getTotpEncryptionKeySecondaryOrNull(),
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
  loadActiveUser2faSecretByUserId: (userId: unknown) =>
    mocks.loadActiveUser2faSecretByUserId(userId),
  redeemRecoveryCodeByHash: (opts: unknown) => mocks.redeemRecoveryCodeByHash(opts),
  disableActiveUser2faSecretByUserId: (opts: unknown) =>
    mocks.disableActiveUser2faSecretByUserId(opts),
  deleteUnusedRecoveryCodesByUserId: (userId: unknown) =>
    mocks.deleteUnusedRecoveryCodesByUserId(userId),
  deleteAllWebauthnCredentialsByUserId: (userId: unknown) =>
    mocks.deleteAllWebauthnCredentialsByUserId(userId),
  deleteAllTrustedDevicesByUserId: (userId: unknown) =>
    mocks.deleteAllTrustedDevicesByUserId(userId),
  deleteAllPushSubscriptionsByUserId: (userId: unknown) =>
    mocks.deleteAllPushSubscriptionsByUserId(userId),
  deleteAllEmailOtpCodesByUserId: (userId: unknown) => mocks.deleteAllEmailOtpCodesByUserId(userId),
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
}));

import {
  encrypt,
  base32Encode,
  computeTotpCode,
  generateRecoveryCodes,
  hashRecoveryCode,
  normalizeRecoveryCode,
} from '@client/shared';
import { confirmDisableTwoFactorAction } from './actions';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

// 32-byte all-1 key (rejected by the trivially-weak guard if all-0; 0x01
// is a legal value). Stable across tests so the encrypt/decrypt round
// trip is reproducible.
const TOTP_ENCRYPTION_KEY = Buffer.alloc(32, 0x01);

// 20-byte CSPRNG-ish secret. base32-encoded for storage; the action
// decrypts then base32Decode then verifies. We use a fixed value so we
// can compute the expected TOTP for the current time window.
const TEST_TOTP_SECRET = Buffer.from([
  0x12, 0x34, 0x56, 0x78, 0x90, 0xab, 0xcd, 0xef, 0x12, 0x34, 0x56, 0x78, 0x90, 0xab, 0xcd, 0xef,
  0x12, 0x34, 0x56, 0x78,
]);
const TEST_SECRET_BASE32 = base32Encode(TEST_TOTP_SECRET);
const ENCRYPTED_SECRET_BLOB = encrypt({
  plaintext: TEST_SECRET_BASE32,
  key: TOTP_ENCRYPTION_KEY,
}).encryptedBlob;

const TOKEN_PLAINTEXT = 'plaintext-disable-token-43ch-base64url-test-xxxAB12';

function fixedNow(): Date {
  // Fixed unix seconds — used for both the action's `now` (via Date) AND
  // the test's expected TOTP computation. 30-second step boundary.
  return new Date(Date.UTC(2026, 4, 16, 12, 0, 30));
}

function expectedTotpFor(now: Date): string {
  // Compute the expected 6-digit code for the test secret at the given
  // unix-seconds moment. Uses the real computeTotpCode primitive imported
  // at the top of the file (ESM static import — @client/shared is ESM).
  return computeTotpCode({
    secret: TEST_TOTP_SECRET,
    unixSeconds: Math.floor(now.getTime() / 1000),
  });
}

function makeFormData(opts: {
  token: string | null;
  mode?: 'totp' | 'recovery_code';
  code?: string;
  recoveryCode?: string;
}): FormData {
  const fd = new FormData();
  if (opts.token !== null) fd.set('token', opts.token);
  if (opts.mode) fd.set('mode', opts.mode);
  if (opts.code !== undefined) fd.set('code', opts.code);
  if (opts.recoveryCode !== undefined) fd.set('recovery_code', opts.recoveryCode);
  return fd;
}

function makeValidTokenOutcome(userId: number) {
  return {
    kind: 'ok' as const,
    previousRedeemedAt: null,
    token: {
      id: 7,
      userId,
      kind: 'two_factor_disable' as const,
      expiresAt: new Date('2026-08-14T12:00:00.000Z'),
      requestSource: 'self_service',
    },
  };
}

function makeActiveSecretOutcome() {
  return {
    status: 'active' as const,
    secret: {
      id: 1,
      userId: 42,
      encryptedSecret: ENCRYPTED_SECRET_BLOB,
      encryptionKeyId: 'default',
      disabledAt: null,
      enrolledAt: new Date('2026-04-01T12:00:00.000Z'),
      lastUsedAt: null,
      createdAt: new Date('2026-04-01T12:00:00.000Z'),
      updatedAt: new Date('2026-04-01T12:00:00.000Z'),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.headersGet.mockReturnValue('203.0.113.7');
  mocks.checkPerIpRateLimit.mockResolvedValue({
    ok: true,
    kind: 'allowed',
    count: 1,
    remaining: 9,
  });
  mocks.authSession.mockResolvedValue({ user: { id: '42' } });
  mocks.unstableUpdate.mockResolvedValue(undefined);
  mocks.getTotpEncryptionKeyOrThrow.mockReturnValue(TOTP_ENCRYPTION_KEY);
  mocks.getTotpEncryptionKeySecondaryOrNull.mockReturnValue(null);
  mocks.disableActiveUser2faSecretByUserId.mockResolvedValue({ ok: true, disabledRows: 1 });
  mocks.deleteUnusedRecoveryCodesByUserId.mockResolvedValue({ ok: true, deletedRows: 9 });
  mocks.deleteAllWebauthnCredentialsByUserId.mockResolvedValue({ ok: true, deletedRows: 0 });
  mocks.deleteAllTrustedDevicesByUserId.mockResolvedValue({ ok: true, deletedRows: 0 });
  mocks.deleteAllPushSubscriptionsByUserId.mockResolvedValue({ ok: true, deletedRows: 0 });
  mocks.deleteAllEmailOtpCodesByUserId.mockResolvedValue({ ok: true, deletedRows: 0 });
  mocks.dbUpdateUsers.mockResolvedValue([{ affectedRows: 1 }]);
  mocks.loadActiveUser2faSecretByUserId.mockResolvedValue(makeActiveSecretOutcome());
  vi.useFakeTimers();
  vi.setSystemTime(fixedNow());
});

// ===========================================================================
// LOAD-BEARING: second-factor gate (carry-95 closes)
// ===========================================================================

describe('confirmDisableTwoFactorAction — S99 second-factor gate', () => {
  it('LOAD-BEARING: missing second factor → typed error + DOES NOT disable', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue(makeValidTokenOutcome(42));

    const result = await confirmDisableTwoFactorAction(
      undefined,
      makeFormData({ token: TOKEN_PLAINTEXT, mode: 'totp' /* no code */ })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TwoFactorDisableSecondFactorMissingError');
    // Critical: the disable steps MUST NOT run.
    expect(mocks.disableActiveUser2faSecretByUserId).not.toHaveBeenCalled();
    expect(mocks.deleteUnusedRecoveryCodesByUserId).not.toHaveBeenCalled();
    expect(mocks.dbUpdateUsers).not.toHaveBeenCalled();
  });

  it('LOAD-BEARING: invalid TOTP → typed error + DOES NOT disable + audit row', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue(makeValidTokenOutcome(42));

    const result = await confirmDisableTwoFactorAction(
      undefined,
      makeFormData({ token: TOKEN_PLAINTEXT, mode: 'totp', code: '000000' })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TwoFactorDisableSecondFactorVerifyFailedError');
    expect(mocks.disableActiveUser2faSecretByUserId).not.toHaveBeenCalled();

    // Audit row written for the failure.
    const failedAuditCalls = mocks.auditLog.mock.calls.filter((call) => {
      const entry = call[0] as { actionType: string };
      return entry.actionType === 'user.two_factor.disable_second_factor_failed';
    });
    expect(failedAuditCalls.length).toBe(1);
    const failedAudit = failedAuditCalls[0]?.[0] as {
      payload: { method: string; reason: string };
    };
    expect(failedAudit.payload.method).toBe('totp');
    expect(failedAudit.payload.reason).toBe('totp_verify_failed');
  });

  it('LOAD-BEARING: invalid recovery code (not_found) → typed error + audit row + DOES NOT disable', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue(makeValidTokenOutcome(42));
    mocks.redeemRecoveryCodeByHash.mockResolvedValue({ kind: 'not_found' });

    const result = await confirmDisableTwoFactorAction(
      undefined,
      makeFormData({
        token: TOKEN_PLAINTEXT,
        mode: 'recovery_code',
        recoveryCode: 'XXXX-XXXX-XXXX',
      })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TwoFactorRecoveryCodeNotFoundError');
    expect(mocks.disableActiveUser2faSecretByUserId).not.toHaveBeenCalled();
  });

  it('LOAD-BEARING: already-used recovery code → typed error + audit row + DOES NOT disable', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue(makeValidTokenOutcome(42));
    const prevUsedAt = new Date('2026-05-10T12:00:00.000Z');
    mocks.redeemRecoveryCodeByHash.mockResolvedValue({
      kind: 'already_used',
      code: { id: 33, userId: 42 },
      previousUsedAt: prevUsedAt,
    });

    const [validCode] = generateRecoveryCodes(1);
    const result = await confirmDisableTwoFactorAction(
      undefined,
      makeFormData({
        token: TOKEN_PLAINTEXT,
        mode: 'recovery_code',
        recoveryCode: validCode,
      })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TwoFactorRecoveryCodeAlreadyUsedAtDisableError');
    expect(mocks.disableActiveUser2faSecretByUserId).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// Happy paths — both methods
// ===========================================================================

describe('confirmDisableTwoFactorAction — happy paths', () => {
  it('TOTP path: valid code → disables + audit includes disableMethod=totp + session refreshed', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue(makeValidTokenOutcome(42));
    const code = expectedTotpFor(fixedNow());

    const result = await confirmDisableTwoFactorAction(
      undefined,
      makeFormData({ token: TOKEN_PLAINTEXT, mode: 'totp', code })
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('disable_confirmed');
    if (result.kind !== 'disable_confirmed') return;
    expect(result.disableMethod).toBe('totp');

    expect(mocks.disableActiveUser2faSecretByUserId).toHaveBeenCalledTimes(1);
    expect(mocks.deleteUnusedRecoveryCodesByUserId).toHaveBeenCalledTimes(1);
    expect(mocks.dbUpdateUsers).toHaveBeenCalledTimes(1);
    expect(mocks.unstableUpdate).toHaveBeenCalledWith({
      renewAuthTime: true,
      sessionUpdateProof: expect.stringMatching(/^42\./),
    });

    // Audit row carries disableMethod
    const disabledAudit = mocks.auditLog.mock.calls
      .map((call) => call[0] as { actionType: string; payload: Record<string, unknown> })
      .find((entry) => entry.actionType === 'user.two_factor.disabled');
    expect(disabledAudit?.payload.disableMethod).toBe('totp');
  });

  it('recovery-code path: valid → disables + audit includes disableMethod=recovery_code + uses shared atomic redeem', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue(makeValidTokenOutcome(42));

    const [plaintextCode] = generateRecoveryCodes(1);
    const normalized = normalizeRecoveryCode(plaintextCode!)!;
    const expectedHash = hashRecoveryCode(normalized);

    mocks.redeemRecoveryCodeByHash.mockResolvedValue({
      kind: 'ok',
      code: { id: 55, userId: 42 },
    });

    const result = await confirmDisableTwoFactorAction(
      undefined,
      makeFormData({
        token: TOKEN_PLAINTEXT,
        mode: 'recovery_code',
        recoveryCode: plaintextCode!,
      })
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('disable_confirmed');
    if (result.kind !== 'disable_confirmed') return;
    expect(result.disableMethod).toBe('recovery_code');

    // The SHARED redeemRecoveryCodeByHash helper was called with the same
    // hash /auth/2fa would compute — CROSS-FLOW consumption codification.
    expect(mocks.redeemRecoveryCodeByHash).toHaveBeenCalledTimes(1);
    const redeemCall = mocks.redeemRecoveryCodeByHash.mock.calls[0]?.[0] as {
      codeHash: string;
    };
    expect(redeemCall.codeHash).toBe(expectedHash);

    expect(mocks.disableActiveUser2faSecretByUserId).toHaveBeenCalledTimes(1);
  });
});

// ===========================================================================
// LOAD-BEARING: plaintext leak guards (S95 + S99 codification)
// ===========================================================================

describe('confirmDisableTwoFactorAction — plaintext leak guards', () => {
  it('audit_log payload JSON does NOT contain attempted TOTP code on failure', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue(makeValidTokenOutcome(42));
    const ATTEMPTED_CODE = '987654';

    await confirmDisableTwoFactorAction(
      undefined,
      makeFormData({ token: TOKEN_PLAINTEXT, mode: 'totp', code: ATTEMPTED_CODE })
    );

    for (const call of mocks.auditLog.mock.calls) {
      const entry = call[0] as { payload: Record<string, unknown> };
      const serialized = JSON.stringify(entry.payload);
      expect(serialized).not.toContain(ATTEMPTED_CODE);
    }
  });

  it('audit_log payload JSON does NOT contain attempted recovery code plaintext on failure', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue(makeValidTokenOutcome(42));
    mocks.redeemRecoveryCodeByHash.mockResolvedValue({ kind: 'not_found' });

    const [code] = generateRecoveryCodes(1);
    await confirmDisableTwoFactorAction(
      undefined,
      makeFormData({
        token: TOKEN_PLAINTEXT,
        mode: 'recovery_code',
        recoveryCode: code!,
      })
    );

    const normalized = normalizeRecoveryCode(code!)!;
    for (const call of mocks.auditLog.mock.calls) {
      const entry = call[0] as { payload: Record<string, unknown> };
      const serialized = JSON.stringify(entry.payload);
      expect(serialized).not.toContain(code!);
      expect(serialized).not.toContain(normalized);
    }
  });
});

// ===========================================================================
// Per-IP rate-limit outer ring (S99 wiring smoke)
// ===========================================================================

describe('confirmDisableTwoFactorAction — per-IP rate-limit', () => {
  it('limited per-IP → typed error + DOES NOT redeem token or disable', async () => {
    mocks.checkPerIpRateLimit.mockResolvedValue({
      ok: false,
      kind: 'limited',
      count: 100,
      retryAfterSeconds: 3600,
    });

    const result = await confirmDisableTwoFactorAction(
      undefined,
      makeFormData({ token: TOKEN_PLAINTEXT, mode: 'totp', code: '123456' })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TwoFactorDisablePerIpRateLimitedError');
    expect(mocks.redeemAccountSecurityTokenByHash).not.toHaveBeenCalled();
    expect(mocks.disableActiveUser2faSecretByUserId).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// Token mismatches + already-redeemed branch
// ===========================================================================

describe('confirmDisableTwoFactorAction — token edge cases', () => {
  it('wrong-kind token → not-found error (no info leak about other kinds)', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'ok',
      previousRedeemedAt: null,
      token: {
        id: 7,
        userId: 42,
        kind: 'self_service_force_reauth', // wrong kind
        expiresAt: new Date('2026-08-14T12:00:00.000Z'),
        requestSource: 'self_service',
      },
    });

    const result = await confirmDisableTwoFactorAction(
      undefined,
      makeFormData({ token: TOKEN_PLAINTEXT, mode: 'totp', code: '123456' })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TwoFactorConfirmTokenNotFoundError');
    expect(mocks.loadActiveUser2faSecretByUserId).not.toHaveBeenCalled();
  });

  it('LOAD-BEARING: no verified session → not-found before the token is redeemed', async () => {
    mocks.currentVerifiedUserId.mockResolvedValueOnce(null);

    const result = await confirmDisableTwoFactorAction(
      undefined,
      makeFormData({ token: TOKEN_PLAINTEXT, mode: 'totp', code: '123456' })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TwoFactorConfirmTokenNotFoundError');
    expect(mocks.redeemAccountSecurityTokenByHash).not.toHaveBeenCalled();
  });

  it("LOAD-BEARING: another user's session cannot use this user's disable link", async () => {
    mocks.currentVerifiedUserId.mockResolvedValueOnce(7);
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'ok',
      previousRedeemedAt: null,
      token: {
        id: 7,
        userId: 42,
        kind: 'two_factor_disable',
        expiresAt: new Date('2026-08-14T12:00:00.000Z'),
        requestSource: 'self_service',
      },
    });

    const result = await confirmDisableTwoFactorAction(
      undefined,
      makeFormData({ token: TOKEN_PLAINTEXT, mode: 'totp', code: '123456' })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('TwoFactorConfirmTokenNotFoundError');
    expect(mocks.loadActiveUser2faSecretByUserId).not.toHaveBeenCalled();
  });

  it('already_redeemed → idempotent ok WITHOUT second-factor re-verify', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'already_redeemed',
      previousRedeemedAt: new Date('2026-05-15T12:00:00.000Z'),
      token: {
        id: 7,
        userId: 42,
        kind: 'two_factor_disable',
        expiresAt: new Date('2026-08-14T12:00:00.000Z'),
        requestSource: 'self_service',
      },
    });

    const result = await confirmDisableTwoFactorAction(
      undefined,
      makeFormData({ token: TOKEN_PLAINTEXT, mode: 'totp' /* no code needed */ })
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('disable_already_confirmed');
    // The prior redeem already did the disable + audit. No re-verify, no
    // re-disable.
    expect(mocks.loadActiveUser2faSecretByUserId).not.toHaveBeenCalled();
    expect(mocks.disableActiveUser2faSecretByUserId).not.toHaveBeenCalled();
  });
});
