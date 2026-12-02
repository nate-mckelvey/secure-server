/**
 * apps/web/app/account/security/2fa/email-otp/actions.integration.test.ts
 *
 * S112 — Integration test for the email-OTP 2FA enrollment surface (FIFTH
 * member of the S98 2FA enrollment class; closes rule-of-five). First
 * production feature to use the S111 application-layer integration-test
 * safety net from Day 1.
 *
 * The LOAD-BEARING invariant this surface defends (per the action's own
 * codification at apps/web/app/account/security/2fa/email-otp/actions.ts):
 * the audit_log payload_json MUST NOT contain the plaintext 6-digit code
 * OR any plaintext recovery code substring. The unit-test counterpart
 * asserts this against mocked DB writes; this integration test asserts
 * against REAL audit_log rows landed via the real `@/lib/audit-log` +
 * `@client/db` stack.
 *
 * Coverage (one focused two-step happy-path test exercising the full
 * enroll-send → enroll-verify lifecycle):
 *
 *   Step A — enrollEmailOtpAction:
 *     - user_2fa_email_otp_secrets row inserted with code_hash (NOT
 *       plaintext) + sentToEmail = user.email + expires_at in the future
 *       + consumed_at IS NULL
 *     - sendEmailOtpCode helper invoked once with the right recipient +
 *       a 6-digit plaintext code
 *     - audit_log row at action_type='user.two_factor.email_otp.
 *       enroll_code_sent' with payload that EXCLUDES the plaintext code
 *
 *   Step B — verifyEmailOtpEnrollmentAction (using the plaintext captured
 *   from Step A's send-helper mock spy):
 *     - users.twoFactorEnabledAt flipped from NULL → timestamp
 *     - user_2fa_email_otp_secrets row's consumed_at flipped to a timestamp
 *     - user_2fa_recovery_codes batch (10 rows) inserted with hashed codes
 *     - audit_log row at action_type='user.two_factor.email_otp.
 *       enrollment_verified' with payload that EXCLUDES plaintext code +
 *       plaintext recovery codes
 *     - audit_log row at action_type='user.two_factor.enrolled' (canonical
 *       cross-class action) with method='email_otp'
 *
 * Mock surface:
 *
 *   - global.fetch — Turnstile siteverify endpoint mock (returns success).
 *   - @/lib/rate-limit/email-otp-rate-limit — both rate-limit calls return
 *     {ok: true, kind: 'allowed', ...} so the path proceeds without Redis.
 *   - @/lib/auth-helpers.requireSignedInUser — returns the synthetic user
 *     row inserted via the harness.
 *   - @sentry/nextjs — silent.
 *   - ./_lib/send-email-otp-code — captures the plaintext code (so Step B
 *     can supply it as the user-typed form value). Resend SDK never
 *     actually called.
 *
 *   ENV (set in beforeEach):
 *     - TURNSTILE_SECRET_KEY — non-empty so the action's siteverify path
 *       runs (the fetch mock then returns success).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

import { setupIntegrationTestDb, insertSyntheticUser } from '@/test-utils/server-action-harness';
import type { IntegrationTestDb } from '@/test-utils/server-action-harness';

const mocks = vi.hoisted(() => ({
  requireSignedInUser: vi.fn(),
  checkEnrollSendRateLimit: vi.fn(),
  checkEnrollVerifyRateLimit: vi.fn(),
  sendEmailOtpCode: vi.fn(),
  sentryCaptureException: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (k: string) => (k === 'x-forwarded-for' ? '203.0.113.7' : null) }),
  cookies: () => ({ get: () => undefined }),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));

vi.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
}));

vi.mock('@/lib/auth-helpers', () => ({
  requireSignedInUser: (...args: unknown[]) => mocks.requireSignedInUser(...args),
}));

vi.mock('@/lib/rate-limit/email-otp-rate-limit', () => ({
  checkEmailOtpEnrollSendRateLimit: (opts: unknown) => mocks.checkEnrollSendRateLimit(opts),
  checkEmailOtpEnrollVerifyRateLimit: (opts: unknown) => mocks.checkEnrollVerifyRateLimit(opts),
}));

vi.mock('./_lib/send-email-otp-code', () => ({
  sendEmailOtpCode: (opts: unknown) => mocks.sendEmailOtpCode(opts),
}));

let harness: IntegrationTestDb;
const originalFetch = global.fetch;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('2fa-email-otp-enroll-verify');
});

afterAll(async () => {
  await harness.cleanup();
  global.fetch = originalFetch;
});

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TURNSTILE_SECRET_KEY = 'turnstile-test-secret';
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
  mocks.sendEmailOtpCode.mockResolvedValue({ ok: true, providerMessageId: 'msg_test' });
  // Cloudflare siteverify mock — returns success for any token + any action.
  global.fetch = vi.fn(async () => ({
    json: async () => ({ success: true, action: 'email_otp_enroll' }),
  })) as unknown as typeof fetch;
});

describe('email-OTP enrollment — integration (plaintext-leak guard + two-step lifecycle)', () => {
  it('enroll-send + enroll-verify happy path: writes hashed code + flips flag + INSERTs recovery codes WITHOUT plaintext leakage', async () => {
    const user = await insertSyntheticUser(harness.conn, {
      email: 'email-otp-user@s112.local',
      role: 'client_user',
    });

    mocks.requireSignedInUser.mockResolvedValue({
      id: user.id,
      email: user.email,
      name: user.name,
      role: 'client_user',
    });

    // -----------------------------------------------------------------------
    // Step A — enroll-send. Mints code, INSERTs pending row, sends email.
    // -----------------------------------------------------------------------
    // Match the Turnstile mock to the enroll-send action label so the
    // action-mismatch branch doesn't fire.
    global.fetch = vi.fn(async () => ({
      json: async () => ({ success: true, action: 'email_otp_enroll' }),
    })) as unknown as typeof fetch;

    const { enrollEmailOtpAction, verifyEmailOtpEnrollmentAction } = await import('./actions');

    const fdSend = new FormData();
    fdSend.set('cf-turnstile-response', 'turnstile-test-token');
    const sendResult = await enrollEmailOtpAction(undefined, fdSend);

    expect(sendResult.ok).toBe(true);
    if (!sendResult.ok || sendResult.kind !== 'email_otp_sent') {
      throw new Error(`expected email_otp_sent, got ${JSON.stringify(sendResult)}`);
    }
    expect(sendResult.sentToEmail).toBe(user.email);

    // Capture the plaintext code passed to the sendEmailOtpCode mock.
    expect(mocks.sendEmailOtpCode).toHaveBeenCalledTimes(1);
    const sendArgs = mocks.sendEmailOtpCode.mock.calls[0]![0] as {
      to: string;
      code: string;
      purpose: string;
      generationBatchId: string;
    };
    expect(sendArgs.to).toBe(user.email);
    expect(sendArgs.purpose).toBe('enrollment');
    expect(sendArgs.code).toMatch(/^[0-9]{6}$/);
    const PLAINTEXT_CODE = sendArgs.code;
    const SEND_BATCH_ID = sendArgs.generationBatchId;

    // user_2fa_email_otp_secrets row landed with code_hash (NOT plaintext).
    const [otpRows] = (await harness.conn.execute(
      `SELECT id, user_id, code_hash, sent_to_email, generation_batch_id, expires_at, consumed_at
         FROM user_2fa_email_otp_secrets WHERE user_id = ? ORDER BY id DESC LIMIT 1`,
      [user.id]
    )) as [
      Array<{
        id: number;
        user_id: number;
        code_hash: string;
        sent_to_email: string;
        generation_batch_id: string;
        expires_at: Date | null;
        consumed_at: Date | null;
      }>,
      unknown,
    ];
    expect(otpRows.length).toBe(1);
    const otpRow = otpRows[0]!;
    expect(otpRow.user_id).toBe(user.id);
    expect(otpRow.sent_to_email).toBe(user.email);
    expect(otpRow.generation_batch_id).toBe(SEND_BATCH_ID);
    expect(otpRow.code_hash).toMatch(/^[0-9a-f]{64}$/);
    // LOAD-BEARING: the SHA-256 hex of the 6-digit code must NOT contain the
    // 6-digit plaintext as a substring. SHA-256 over a 6-digit ASCII string
    // makes hex-substring matching vanishingly improbable but the guard is
    // explicit.
    expect(otpRow.code_hash).not.toContain(PLAINTEXT_CODE);
    expect(otpRow.consumed_at).toBeNull();
    expect(otpRow.expires_at).toBeInstanceOf(Date);
    expect(otpRow.expires_at!.getTime()).toBeGreaterThan(Date.now());

    // audit_log row at enroll_code_sent excludes plaintext.
    const [sentAuditRows] = (await harness.conn.execute(
      `SELECT action_type, payload_json FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'user.two_factor.email_otp.enroll_code_sent'`,
      [user.id]
    )) as [Array<{ action_type: string; payload_json: Record<string, unknown> }>, unknown];
    expect(sentAuditRows.length).toBe(1);
    const sentPayloadStr = JSON.stringify(sentAuditRows[0]!.payload_json);
    expect(sentPayloadStr).not.toContain(PLAINTEXT_CODE);
    expect(sentAuditRows[0]!.payload_json).toMatchObject({
      userId: user.id,
      sentToEmail: user.email,
      secretId: otpRow.id,
      generationBatchId: SEND_BATCH_ID,
    });

    // -----------------------------------------------------------------------
    // Step B — enroll-verify. User types the plaintext code; we consume it.
    // -----------------------------------------------------------------------
    // Switch Turnstile mock to match the verify action label.
    global.fetch = vi.fn(async () => ({
      json: async () => ({ success: true, action: 'email_otp_enroll_verify' }),
    })) as unknown as typeof fetch;

    const fdVerify = new FormData();
    fdVerify.set('cf-turnstile-response', 'turnstile-test-token');
    fdVerify.set('code', PLAINTEXT_CODE);

    const verifyResult = await verifyEmailOtpEnrollmentAction(undefined, fdVerify);

    expect(verifyResult.ok).toBe(true);
    if (!verifyResult.ok || verifyResult.kind !== 'enrollment_verified') {
      throw new Error(`expected enrollment_verified, got ${JSON.stringify(verifyResult)}`);
    }
    expect(verifyResult.recoveryCodes).toHaveLength(10);
    for (const code of verifyResult.recoveryCodes) {
      expect(typeof code).toBe('string');
      expect(code.length).toBeGreaterThan(0);
    }

    // users.twoFactorEnabledAt flipped from NULL → timestamp.
    const [userRows] = (await harness.conn.execute(
      `SELECT two_factor_enabled_at FROM users WHERE id = ?`,
      [user.id]
    )) as [Array<{ two_factor_enabled_at: Date | null }>, unknown];
    expect(userRows[0]!.two_factor_enabled_at).toBeInstanceOf(Date);

    // OTP row's consumed_at flipped.
    const [consumedRows] = (await harness.conn.execute(
      `SELECT consumed_at FROM user_2fa_email_otp_secrets WHERE id = ?`,
      [otpRow.id]
    )) as [Array<{ consumed_at: Date | null }>, unknown];
    expect(consumedRows[0]!.consumed_at).toBeInstanceOf(Date);

    // 10 recovery codes inserted; each is hex SHA-256.
    const [recoveryRows] = (await harness.conn.execute(
      `SELECT code_hash FROM user_2fa_recovery_codes WHERE user_id = ?`,
      [user.id]
    )) as [Array<{ code_hash: string }>, unknown];
    expect(recoveryRows.length).toBe(10);
    for (const r of recoveryRows) {
      expect(r.code_hash).toMatch(/^[0-9a-f]{64}$/);
    }
    // No recovery code plaintext should appear as a code_hash.
    for (const plaintext of verifyResult.recoveryCodes) {
      for (const r of recoveryRows) {
        expect(r.code_hash).not.toBe(plaintext);
      }
    }

    // audit_log row at enrollment_verified excludes plaintext code + recovery
    // codes.
    const [verifiedAuditRows] = (await harness.conn.execute(
      `SELECT action_type, payload_json FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'user.two_factor.email_otp.enrollment_verified'`,
      [user.id]
    )) as [Array<{ action_type: string; payload_json: Record<string, unknown> }>, unknown];
    expect(verifiedAuditRows.length).toBe(1);
    const verifiedPayloadStr = JSON.stringify(verifiedAuditRows[0]!.payload_json);
    expect(verifiedPayloadStr).not.toContain(PLAINTEXT_CODE);
    for (const plaintext of verifyResult.recoveryCodes) {
      expect(verifiedPayloadStr).not.toContain(plaintext);
    }
    expect(verifiedAuditRows[0]!.payload_json).toMatchObject({
      userId: user.id,
      userEmail: user.email,
      recoveryCodesCount: 10,
    });

    // Canonical cross-class action also landed (so admin filters on
    // 'user.two_factor.enrolled' pick up email-OTP enrollments alongside
    // TOTP / WebAuthn / Push enrollments).
    const [canonicalAuditRows] = (await harness.conn.execute(
      `SELECT payload_json FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'user.two_factor.enrolled'`,
      [user.id]
    )) as [Array<{ payload_json: Record<string, unknown> }>, unknown];
    expect(canonicalAuditRows.length).toBe(1);
    expect(canonicalAuditRows[0]!.payload_json).toMatchObject({
      userId: user.id,
      method: 'email_otp',
    });
    // Canonical row must ALSO exclude plaintext.
    const canonicalPayloadStr = JSON.stringify(canonicalAuditRows[0]!.payload_json);
    expect(canonicalPayloadStr).not.toContain(PLAINTEXT_CODE);
    for (const plaintext of verifyResult.recoveryCodes) {
      expect(canonicalPayloadStr).not.toContain(plaintext);
    }
  });
});
