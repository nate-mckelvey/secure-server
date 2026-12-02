/**
 * apps/web/app/account/security/2fa/disable/confirm/actions.integration.test.ts
 *
 * S114 Wave 7 — Integration test for the S98/S99/S102/S103/S105/S114 8-step
 * TOTP disable-confirm Server Action. Closes the self-service disable-confirm
 * surface of carry-NEW-S111-coverage-expansion-remainder.
 *
 * Coverage (3 tests):
 *
 *   Test A — happy path with mode=totp: seeds active TOTP secret + 10
 *   recovery codes + 2 webauthn + 3 trusted devices + 1 push + 3 email-OTP
 *   rows. Submits with token + mode=totp + valid TOTP code. Asserts the
 *   8-step cascade clears ALL methods (S114 extension: email-OTP rows
 *   cleared too — codified all-mechanisms-cleared parity, Q4=YES at S114).
 *
 *   Test B — happy path with mode=recovery_code: redeems a recovery code
 *   atomically via the SHARED redeemRecoveryCodeByHash (cross-flow
 *   consumption with /auth/2fa + email-OTP disable-confirm). Asserts the
 *   same 8-step cascade runs on the recovery-code branch.
 *
 *   Test C — per-IP rate-limit fires BEFORE token redeem: rate-limit
 *   mock returns limited. Asserts NO mutation: no token row state change +
 *   no users.twoFactorEnabledAt flip + no audit row at .disabled.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

import { computeTotpCode, hashRecoveryCode, normalizeRecoveryCode } from '@client/shared';
import {
  setupIntegrationTestDb,
  insertSyntheticUser,
  insertSyntheticTotpEnrollment,
  insertSyntheticRecoveryCodes,
  insertSyntheticWebauthnCredential,
  insertSyntheticTrustedDevice,
  insertSyntheticPushSubscription,
  insertSyntheticEmailOtpSecret,
  insertSyntheticAccountSecurityToken,
  TEST_TOTP_ENCRYPTION_KEY,
  TEST_TOTP_SECRET_BYTES,
} from '@/test-utils/server-action-harness';
import type { IntegrationTestDb } from '@/test-utils/server-action-harness';

const mocks = vi.hoisted(() => ({
  checkPerIpRateLimit: vi.fn(),
  auth: vi.fn(),
  unstable_update: vi.fn(),
  getTotpEncryptionKeyOrThrow: vi.fn(),
  getTotpEncryptionKeySecondaryOrNull: vi.fn(),
  sentryCaptureException: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
  sentryCaptureMessage: vi.fn(),
}));

const TOTP_ENCRYPTION_KEY = TEST_TOTP_ENCRYPTION_KEY;

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (k: string) => (k === 'x-forwarded-for' ? '192.0.2.77' : null) }),
  cookies: () => ({ get: () => undefined }),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));

vi.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
  captureMessage: (...args: unknown[]) => mocks.sentryCaptureMessage(...args),
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
}));

vi.mock('@/auth', () => ({
  auth: (...args: unknown[]) => mocks.auth(...args),
  unstable_update: (...args: unknown[]) => mocks.unstable_update(...args),
}));

vi.mock('@/lib/rate-limit/per-ip', () => ({
  checkPerIpRateLimit: (opts: unknown) => mocks.checkPerIpRateLimit(opts),
}));

vi.mock('@/lib/totp-encryption-key', () => ({
  getTotpEncryptionKeyOrThrow: () => mocks.getTotpEncryptionKeyOrThrow(),
  getTotpEncryptionKeySecondaryOrNull: () => mocks.getTotpEncryptionKeySecondaryOrNull(),
}));

let harness: IntegrationTestDb;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('2fa-totp-disable-confirm');
});

afterAll(async () => {
  await harness.cleanup();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.checkPerIpRateLimit.mockResolvedValue({
    ok: true,
    kind: 'allowed',
    count: 1,
    remaining: 9,
  });
  mocks.auth.mockResolvedValue(null);
  mocks.unstable_update.mockResolvedValue(undefined);
  mocks.getTotpEncryptionKeyOrThrow.mockReturnValue(TOTP_ENCRYPTION_KEY);
  mocks.getTotpEncryptionKeySecondaryOrNull.mockReturnValue(null);
});

/** The disable confirm needs the token owner's own 2FA-verified session. */
function signInAs(userId: number): void {
  mocks.auth.mockResolvedValue({
    user: { id: String(userId), authTime: Math.floor(Date.now() / 1000) },
  });
}

interface SeededState {
  userId: number;
  userEmail: string;
  tokenId: number;
  tokenPlaintext: string;
  totpSecretId: number;
  base32Secret: string;
  unusedCodeIds: number[];
  usedCodeIds: number[];
  recoveryPlaintexts: string[];
  webauthnIds: number[];
  trustedDeviceIds: number[];
  pushSubId: number;
  emailOtpIds: number[];
}

async function seedActiveTotpUser(): Promise<SeededState> {
  const user = await insertSyntheticUser(harness.conn, {
    email: `totp-disable-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@s114.local`,
    role: 'client_user',
  });
  await harness.conn.execute(`UPDATE users SET two_factor_enabled_at = NOW(3) WHERE id = ?`, [
    user.id,
  ]);

  // Active TOTP secret encrypted with TEST_TOTP_ENCRYPTION_KEY. Test
  // computes verify codes from TEST_TOTP_SECRET_BYTES so the keys + bytes
  // stay in sync via the canonical constants.
  const { secretId: totpSecretId, base32Secret } = await insertSyntheticTotpEnrollment(
    harness.conn,
    { userId: user.id }
  );

  // Disable token (kind=two_factor_disable).
  const { tokenId, plaintext: tokenPlaintext } = await insertSyntheticAccountSecurityToken(
    harness.conn,
    {
      userId: user.id,
      kind: 'two_factor_disable',
      requestedIp: '192.0.2.77',
    }
  );

  // 10 recovery codes: 8 unused + 2 used (forensic preservation expected).
  const {
    plaintexts: allPlaintexts,
    usedCodeIds,
    unusedCodeIds,
  } = await insertSyntheticRecoveryCodes(harness.conn, {
    userId: user.id,
    count: 10,
    usedCount: 2,
  });

  // 2 webauthn credentials.
  const webauthnIds: number[] = [];
  for (let i = 0; i < 2; i++) {
    const { id } = await insertSyntheticWebauthnCredential(harness.conn, {
      userId: user.id,
      deviceName: `Dev${i}`,
    });
    webauthnIds.push(id);
  }

  // 3 trusted devices.
  const trustedDeviceIds: number[] = [];
  for (let i = 0; i < 3; i++) {
    const { id } = await insertSyntheticTrustedDevice(harness.conn, {
      userId: user.id,
      deviceName: `TD${i}`,
    });
    trustedDeviceIds.push(id);
  }

  // 1 push subscription.
  const { id: pushSubId } = await insertSyntheticPushSubscription(harness.conn, {
    userId: user.id,
    deviceName: 'iPhone',
  });

  // 3 email-OTP secret rows (S114 — extension target).
  const emailOtpIds: number[] = [];
  for (let i = 0; i < 3; i++) {
    const { secretId } = await insertSyntheticEmailOtpSecret(harness.conn, {
      userId: user.id,
      userEmail: user.email,
    });
    emailOtpIds.push(secretId);
  }

  return {
    userId: user.id,
    userEmail: user.email,
    tokenId,
    tokenPlaintext,
    totpSecretId,
    base32Secret,
    unusedCodeIds,
    usedCodeIds,
    recoveryPlaintexts: allPlaintexts,
    webauthnIds,
    trustedDeviceIds,
    pushSubId,
    emailOtpIds,
  };
}

async function assertFullCascadeRan(state: SeededState): Promise<void> {
  // TOTP secret soft-deleted.
  const [totpRows] = (await harness.conn.execute(
    `SELECT disabled_at FROM user_2fa_secrets WHERE id = ?`,
    [state.totpSecretId]
  )) as [Array<{ disabled_at: Date | null }>, unknown];
  expect(totpRows[0]!.disabled_at).toBeInstanceOf(Date);

  // Unused recovery codes deleted by deleteUnusedRecoveryCodesByUserId
  // (WHERE used_at IS NULL). In Test B (recovery_code mode), the redeemed
  // code's used_at was flipped BEFORE the cascade ran, so it survives the
  // delete — but it's NO LONGER unused. Assert via "no UNUSED rows remain"
  // rather than "the originally-unused IDs are gone."
  const [unusedRows] = (await harness.conn.execute(
    `SELECT COUNT(*) AS n FROM user_2fa_recovery_codes
       WHERE user_id = ? AND used_at IS NULL`,
    [state.userId]
  )) as [Array<{ n: number }>, unknown];
  expect(Number(unusedRows[0]!.n)).toBe(0);

  // Webauthn / trusted devices / push / email-OTP all cleared.
  const [webauthnCount] = (await harness.conn.execute(
    `SELECT COUNT(*) AS n FROM user_2fa_webauthn_credentials WHERE user_id = ?`,
    [state.userId]
  )) as [Array<{ n: number }>, unknown];
  expect(Number(webauthnCount[0]!.n)).toBe(0);

  const [trustedCount] = (await harness.conn.execute(
    `SELECT COUNT(*) AS n FROM user_trusted_devices WHERE user_id = ?`,
    [state.userId]
  )) as [Array<{ n: number }>, unknown];
  expect(Number(trustedCount[0]!.n)).toBe(0);

  const [pushCount] = (await harness.conn.execute(
    `SELECT COUNT(*) AS n FROM user_2fa_push_subscriptions WHERE user_id = ?`,
    [state.userId]
  )) as [Array<{ n: number }>, unknown];
  expect(Number(pushCount[0]!.n)).toBe(0);

  // S114 — email-OTP rows cleared too (all-mechanisms-cleared parity).
  const [otpCount] = (await harness.conn.execute(
    `SELECT COUNT(*) AS n FROM user_2fa_email_otp_secrets WHERE user_id = ?`,
    [state.userId]
  )) as [Array<{ n: number }>, unknown];
  expect(Number(otpCount[0]!.n)).toBe(0);

  // Flip + bump.
  const [userRows] = (await harness.conn.execute(
    `SELECT two_factor_enabled_at, session_version_bumped_at FROM users WHERE id = ?`,
    [state.userId]
  )) as [
    Array<{ two_factor_enabled_at: Date | null; session_version_bumped_at: Date | null }>,
    unknown,
  ];
  expect(userRows[0]!.two_factor_enabled_at).toBeNull();
  expect(userRows[0]!.session_version_bumped_at).toBeInstanceOf(Date);

  // Token redeemed.
  const [tokenRows] = (await harness.conn.execute(
    `SELECT redeemed_at FROM account_security_tokens WHERE id = ?`,
    [state.tokenId]
  )) as [Array<{ redeemed_at: Date | null }>, unknown];
  expect(tokenRows[0]!.redeemed_at).toBeInstanceOf(Date);
}

describe('confirmDisableTwoFactorAction — integration', () => {
  it('Test A: mode=totp happy path runs full 8-step cascade including S114 email-OTP clear', async () => {
    const state = await seedActiveTotpUser();
    signInAs(state.userId);

    // Compute a valid TOTP code for the seeded secret. TEST_TOTP_SECRET_BYTES
    // is the canonical raw-bytes form whose base32 was encrypted at seed time
    // (via insertSyntheticTotpEnrollment defaults).
    const totpCode = computeTotpCode({
      secret: TEST_TOTP_SECRET_BYTES,
      unixSeconds: Math.floor(Date.now() / 1000),
    });

    const { confirmDisableTwoFactorAction } = await import('./actions');

    const fd = new FormData();
    fd.set('token', state.tokenPlaintext);
    fd.set('mode', 'totp');
    fd.set('code', totpCode);

    const result = await confirmDisableTwoFactorAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'disable_confirmed') {
      throw new Error(`expected disable_confirmed, got ${JSON.stringify(result)}`);
    }
    expect(result.disableMethod).toBe('totp');

    await assertFullCascadeRan(state);

    // Audit payload includes S114-extended deletedEmailOtpRows field.
    const [auditRows] = (await harness.conn.execute(
      `SELECT payload_json FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'user.two_factor.disabled'`,
      [state.userId]
    )) as [Array<{ payload_json: Record<string, unknown> }>, unknown];
    expect(auditRows.length).toBe(1);
    expect(auditRows[0]!.payload_json).toMatchObject({
      userId: state.userId,
      accountSecurityTokenId: state.tokenId,
      deletedRecoveryCodes: 8,
      deletedWebauthnCredentials: 2,
      deletedTrustedDevices: 3,
      deletedPushSubscriptions: 1,
      deletedEmailOtpRows: 3,
      disableMethod: 'totp',
    });
    // Anti-leak: plaintext token + plaintext TOTP code excluded from payload.
    const payloadStr = JSON.stringify(auditRows[0]!.payload_json);
    expect(payloadStr).not.toContain(state.tokenPlaintext);
    expect(payloadStr).not.toContain(totpCode);
  });

  it('Test B: mode=recovery_code happy path atomic-redeems recovery code via SHARED helper + runs full cascade', async () => {
    const state = await seedActiveTotpUser();
    signInAs(state.userId);
    // Pick an UNUSED recovery code (index >= 2).
    const recoveryPlaintext = state.recoveryPlaintexts[5]!;

    const { confirmDisableTwoFactorAction } = await import('./actions');

    const fd = new FormData();
    fd.set('token', state.tokenPlaintext);
    fd.set('mode', 'recovery_code');
    fd.set('recovery_code', recoveryPlaintext);

    const result = await confirmDisableTwoFactorAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'disable_confirmed') {
      throw new Error(`expected disable_confirmed, got ${JSON.stringify(result)}`);
    }
    expect(result.disableMethod).toBe('recovery_code');

    // The redeemed recovery code survives the cascade (used_at SET = NOT
    // deleted by the WHERE used_at IS NULL filter in deleteUnusedRecoveryCodesByUserId).
    const redeemedCodeHash = hashRecoveryCode(normalizeRecoveryCode(recoveryPlaintext)!);
    const [redeemedRows] = (await harness.conn.execute(
      `SELECT used_at FROM user_2fa_recovery_codes WHERE code_hash = ?`,
      [redeemedCodeHash]
    )) as [Array<{ used_at: Date | null }>, unknown];
    expect(redeemedRows[0]!.used_at).toBeInstanceOf(Date);

    await assertFullCascadeRan(state);

    // Audit payload carries disableMethod=recovery_code + email-OTP delete count.
    const [auditRows] = (await harness.conn.execute(
      `SELECT payload_json FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'user.two_factor.disabled'`,
      [state.userId]
    )) as [Array<{ payload_json: Record<string, unknown> }>, unknown];
    expect(auditRows.length).toBe(1);
    expect(auditRows[0]!.payload_json).toMatchObject({
      disableMethod: 'recovery_code',
      deletedEmailOtpRows: 3,
    });
    const payloadStr = JSON.stringify(auditRows[0]!.payload_json);
    expect(payloadStr).not.toContain(state.tokenPlaintext);
    expect(payloadStr).not.toContain(recoveryPlaintext);
  });

  it('Test C: per-IP rate-limit fires BEFORE any DB mutation', async () => {
    const state = await seedActiveTotpUser();
    signInAs(state.userId);
    mocks.checkPerIpRateLimit.mockResolvedValue({
      ok: false,
      kind: 'limited',
      retryAfterSeconds: 3600,
    });

    const { confirmDisableTwoFactorAction } = await import('./actions');

    const fd = new FormData();
    fd.set('token', state.tokenPlaintext);
    fd.set('mode', 'totp');
    fd.set('code', '000000');

    const result = await confirmDisableTwoFactorAction(undefined, fd);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected ok=false');
    expect(result.name).toBe('TwoFactorDisablePerIpRateLimitedError');

    // Token row UNMODIFIED.
    const [tokenRows] = (await harness.conn.execute(
      `SELECT redeemed_at FROM account_security_tokens WHERE id = ?`,
      [state.tokenId]
    )) as [Array<{ redeemed_at: Date | null }>, unknown];
    expect(tokenRows[0]!.redeemed_at).toBeNull();

    // 2FA flag UNCHANGED.
    const [userRows] = (await harness.conn.execute(
      `SELECT two_factor_enabled_at FROM users WHERE id = ?`,
      [state.userId]
    )) as [Array<{ two_factor_enabled_at: Date | null }>, unknown];
    expect(userRows[0]!.two_factor_enabled_at).toBeInstanceOf(Date);

    // NO .disabled audit row.
    const [auditRows] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'user.two_factor.disabled'`,
      [state.userId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(auditRows[0]!.n)).toBe(0);

    // TOTP secret NOT soft-deleted; recovery codes NOT touched; etc.
    const [totpRows] = (await harness.conn.execute(
      `SELECT disabled_at FROM user_2fa_secrets WHERE id = ?`,
      [state.totpSecretId]
    )) as [Array<{ disabled_at: Date | null }>, unknown];
    expect(totpRows[0]!.disabled_at).toBeNull();
  });
});
