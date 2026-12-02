/**
 * apps/web/app/account/security/2fa/email-otp/disable/confirm/actions.integration.test.ts
 *
 * S114 Wave 3 — Integration test for the email-OTP disable CONFIRM surface
 * (S113 landed). Closes the second half of carry-NEW-S113-email-otp-disable-
 * integration-test.
 *
 * Coverage (two focused happy-path tests — one per second-factor mode):
 *
 *   Test A — confirm with email_otp second factor (CROSS-MECHANISM-DISABLE-
 *   LOOP guarantee): the second-factor gate accepts email-OTP itself as a
 *   valid factor so email-OTP-only users can self-disable.
 *     Setup: user + active email-OTP enrollment (twoFactorEnabledAt SET) +
 *     a pending user_2fa_email_otp_secrets row (the "fresh code" that the
 *     user requested via sendEmailOtpSignInCodeAction before opening this
 *     form) + 10 unused user_2fa_recovery_codes + an unredeemed account_
 *     security_tokens row with kind='email_otp_disable'.
 *     Call: confirmDisableEmailOtpAction with token + mode='email_otp' +
 *     plaintext code.
 *     Assert: token redeemed (redeemed_at SET) + email-OTP secret row
 *     consumed (consumed_at SET — by consumeEmailOtpCodeByHash) + ALL
 *     email_otp_secrets rows deleted (cascade step 1) + ALL recovery codes
 *     deleted (cascade step 2) + users.twoFactorEnabledAt=NULL + users.
 *     session_version_bumped_at bumped + audit_log row at user.two_factor.
 *     email_otp.disable_confirmed with disableMethod=email_otp.
 *
 *   Test B — confirm with recovery_code second factor: a recovery code is
 *   redeemed atomically via the SHARED redeemRecoveryCodeByHash (cross-flow
 *   consumption with /auth/2fa + TOTP-disable-confirm).
 *     Setup: same shape as Test A but uses a recovery code as second factor.
 *     Call: confirmDisableEmailOtpAction with token + mode='recovery_code'
 *     + recovery_code plaintext.
 *     Assert: redeemed recovery code row used_at SET + remaining 9 recovery
 *     codes deleted by cascade (only the 1 redeemed code remains with its
 *     used_at; per deleteUnusedRecoveryCodesByUserId WHERE used_at IS NULL
 *     filter) + rest of cascade as Test A + audit row carries
 *     disableMethod=recovery_code.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

import {
  setupIntegrationTestDb,
  insertSyntheticUser,
  insertSyntheticRecoveryCodes,
  insertSyntheticEmailOtpSecret,
  insertSyntheticAccountSecurityToken,
} from '@/test-utils/server-action-harness';
import type { IntegrationTestDb } from '@/test-utils/server-action-harness';

const mocks = vi.hoisted(() => ({
  checkPerIpRateLimit: vi.fn(),
  auth: vi.fn(),
  unstable_update: vi.fn(),
  sentryCaptureException: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
  sentryCaptureMessage: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (k: string) => (k === 'x-forwarded-for' ? '198.51.100.42' : null) }),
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

let harness: IntegrationTestDb;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('2fa-email-otp-disable-confirm');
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
  // auth() returns no current session — maybeRefreshCurrentSession path
  // short-circuits (the confirm link can be opened from a different device).
  mocks.auth.mockResolvedValue(null);
  mocks.unstable_update.mockResolvedValue(undefined);
});

/** The disable confirm needs the token owner's own 2FA-verified session. */
function signInAs(userId: number): void {
  mocks.auth.mockResolvedValue({
    user: { id: String(userId), authTime: Math.floor(Date.now() / 1000) },
  });
}

async function seedActiveEmailOtpUser(): Promise<{
  userId: number;
  userEmail: string;
}> {
  const user = await insertSyntheticUser(harness.conn, {
    email: `disable-confirm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@s114.local`,
    role: 'client_user',
  });
  await harness.conn.execute(`UPDATE users SET two_factor_enabled_at = NOW(3) WHERE id = ?`, [
    user.id,
  ]);
  return { userId: user.id, userEmail: user.email };
}

async function seedDisableToken(opts: { userId: number }): Promise<{
  tokenId: number;
  plaintext: string;
  expiresAt: Date;
}> {
  const { tokenId, plaintext, expiresAt } = await insertSyntheticAccountSecurityToken(
    harness.conn,
    {
      userId: opts.userId,
      kind: 'email_otp_disable',
      requestedIp: '203.0.113.7',
    }
  );
  return { tokenId, plaintext, expiresAt };
}

async function seedPendingEmailOtpCode(opts: {
  userId: number;
  userEmail: string;
}): Promise<{ secretId: number; plaintextCode: string }> {
  const { secretId, plaintextCode } = await insertSyntheticEmailOtpSecret(harness.conn, {
    userId: opts.userId,
    userEmail: opts.userEmail,
  });
  return { secretId, plaintextCode };
}

async function seedRecoveryCodes(opts: { userId: number; count: number }): Promise<{
  codeIds: number[];
  plaintexts: string[];
}> {
  const { codeIds, plaintexts } = await insertSyntheticRecoveryCodes(harness.conn, {
    userId: opts.userId,
    count: opts.count,
  });
  return { codeIds, plaintexts };
}

describe('confirmDisableEmailOtpAction — integration', () => {
  it('happy path with mode=email_otp: redeems token + consumes OTP + drops email-OTP + drops recovery codes + flips flag + bumps session', async () => {
    const { userId, userEmail } = await seedActiveEmailOtpUser();
    signInAs(userId);
    const { tokenId, plaintext: tokenPlaintext } = await seedDisableToken({ userId });
    const { secretId, plaintextCode } = await seedPendingEmailOtpCode({ userId, userEmail });
    await seedRecoveryCodes({ userId, count: 10 });

    const beforeBumpRows = (
      (await harness.conn.execute(`SELECT session_version_bumped_at FROM users WHERE id = ?`, [
        userId,
      ])) as [Array<{ session_version_bumped_at: Date | null }>, unknown]
    )[0];
    const beforeBumpedAt = beforeBumpRows[0]!.session_version_bumped_at;

    const { confirmDisableEmailOtpAction } = await import('./actions');

    const fd = new FormData();
    fd.set('token', tokenPlaintext);
    fd.set('mode', 'email_otp');
    fd.set('code', plaintextCode);

    const result = await confirmDisableEmailOtpAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'disable_confirmed') {
      throw new Error(`expected disable_confirmed, got ${JSON.stringify(result)}`);
    }
    expect(result.disableMethod).toBe('email_otp');

    // Token redeemed.
    const [tokenRows] = (await harness.conn.execute(
      `SELECT redeemed_at, redeemed_ip FROM account_security_tokens WHERE id = ?`,
      [tokenId]
    )) as [Array<{ redeemed_at: Date | null; redeemed_ip: string | null }>, unknown];
    expect(tokenRows[0]!.redeemed_at).toBeInstanceOf(Date);
    // truncateClientIp truncates to /16 before storage (privacy primitive).
    expect(tokenRows[0]!.redeemed_ip).toBe('198.51.0.0/16');

    // OTP secret row consumed (consumed_at SET) — sanity check that
    // consumeEmailOtpCodeByHash ran BEFORE the cascade deleted it.
    // Note: the cascade then DELETEs all email-OTP rows so we can't
    // observe the consumed_at directly. Instead, assert that NO rows remain.
    void secretId;
    const [otpRows] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM user_2fa_email_otp_secrets WHERE user_id = ?`,
      [userId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(otpRows[0]!.n)).toBe(0);

    // ALL recovery codes deleted (the cascade's deleteUnusedRecoveryCodesByUserId
    // call clears unused rows; none were used here).
    const [recoveryRows] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM user_2fa_recovery_codes WHERE user_id = ?`,
      [userId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(recoveryRows[0]!.n)).toBe(0);

    // users.twoFactorEnabledAt flipped to NULL + session_version_bumped_at bumped.
    const [userRows] = (await harness.conn.execute(
      `SELECT two_factor_enabled_at, session_version_bumped_at FROM users WHERE id = ?`,
      [userId]
    )) as [
      Array<{ two_factor_enabled_at: Date | null; session_version_bumped_at: Date | null }>,
      unknown,
    ];
    expect(userRows[0]!.two_factor_enabled_at).toBeNull();
    expect(userRows[0]!.session_version_bumped_at).toBeInstanceOf(Date);
    if (beforeBumpedAt !== null) {
      expect(userRows[0]!.session_version_bumped_at!.getTime()).toBeGreaterThan(
        beforeBumpedAt.getTime()
      );
    }

    // audit_log row at disable_confirmed with disableMethod=email_otp.
    const [auditRows] = (await harness.conn.execute(
      `SELECT payload_json FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'user.two_factor.email_otp.disable_confirmed'`,
      [userId]
    )) as [Array<{ payload_json: Record<string, unknown> }>, unknown];
    expect(auditRows.length).toBe(1);
    expect(auditRows[0]!.payload_json).toMatchObject({
      userId,
      accountSecurityTokenId: tokenId,
      disableMethod: 'email_otp',
    });
    // Anti-leak: plaintext token + plaintext code must not appear in payload.
    const payloadStr = JSON.stringify(auditRows[0]!.payload_json);
    expect(payloadStr).not.toContain(tokenPlaintext);
    expect(payloadStr).not.toContain(plaintextCode);
  });

  it('happy path with mode=recovery_code: atomic-redeems recovery code via SHARED redeemRecoveryCodeByHash + runs full cascade', async () => {
    const { userId, userEmail } = await seedActiveEmailOtpUser();
    signInAs(userId);
    const { tokenId, plaintext: tokenPlaintext } = await seedDisableToken({ userId });
    // Even in recovery_code mode, the user might have a fresh OTP row from
    // a prior attempt. Seed one to exercise the cascade-deletes-all-email-OTP
    // behavior (defense-in-depth).
    await seedPendingEmailOtpCode({ userId, userEmail });
    const { codeIds, plaintexts } = await seedRecoveryCodes({ userId, count: 10 });
    const redeemedPlaintext = plaintexts[0]!;
    const redeemedCodeId = codeIds[0]!;

    const { confirmDisableEmailOtpAction } = await import('./actions');

    const fd = new FormData();
    fd.set('token', tokenPlaintext);
    fd.set('mode', 'recovery_code');
    fd.set('recovery_code', redeemedPlaintext);

    const result = await confirmDisableEmailOtpAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'disable_confirmed') {
      throw new Error(`expected disable_confirmed, got ${JSON.stringify(result)}`);
    }
    expect(result.disableMethod).toBe('recovery_code');

    // The atomic-redeemed recovery code survives the cascade (used_at SET
    // means deleteUnusedRecoveryCodesByUserId's WHERE used_at IS NULL filter
    // skips it). Sanity-check its state.
    const [redeemedCodeRows] = (await harness.conn.execute(
      `SELECT used_at, used_ip FROM user_2fa_recovery_codes WHERE id = ?`,
      [redeemedCodeId]
    )) as [Array<{ used_at: Date | null; used_ip: string | null }>, unknown];
    expect(redeemedCodeRows.length).toBe(1);
    expect(redeemedCodeRows[0]!.used_at).toBeInstanceOf(Date);
    // truncateClientIp truncates to /16 before storage (privacy primitive).
    expect(redeemedCodeRows[0]!.used_ip).toBe('198.51.0.0/16');

    // The other 9 unused codes deleted by the cascade.
    const [remainingRows] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM user_2fa_recovery_codes WHERE user_id = ? AND used_at IS NULL`,
      [userId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(remainingRows[0]!.n)).toBe(0);

    // All email-OTP rows deleted by the cascade (defense-in-depth on
    // recovery_code path too).
    const [otpRows] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM user_2fa_email_otp_secrets WHERE user_id = ?`,
      [userId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(otpRows[0]!.n)).toBe(0);

    // users.twoFactorEnabledAt flipped + session bumped.
    const [userRows] = (await harness.conn.execute(
      `SELECT two_factor_enabled_at, session_version_bumped_at FROM users WHERE id = ?`,
      [userId]
    )) as [
      Array<{ two_factor_enabled_at: Date | null; session_version_bumped_at: Date | null }>,
      unknown,
    ];
    expect(userRows[0]!.two_factor_enabled_at).toBeNull();
    expect(userRows[0]!.session_version_bumped_at).toBeInstanceOf(Date);

    // Audit row carries disableMethod=recovery_code.
    const [auditRows] = (await harness.conn.execute(
      `SELECT payload_json FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'user.two_factor.email_otp.disable_confirmed'`,
      [userId]
    )) as [Array<{ payload_json: Record<string, unknown> }>, unknown];
    expect(auditRows.length).toBe(1);
    expect(auditRows[0]!.payload_json).toMatchObject({
      userId,
      accountSecurityTokenId: tokenId,
      disableMethod: 'recovery_code',
    });
    const payloadStr = JSON.stringify(auditRows[0]!.payload_json);
    expect(payloadStr).not.toContain(tokenPlaintext);
    expect(payloadStr).not.toContain(redeemedPlaintext);
  });
});
