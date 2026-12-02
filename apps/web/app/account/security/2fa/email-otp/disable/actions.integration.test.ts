/**
 * apps/web/app/account/security/2fa/email-otp/disable/actions.integration.test.ts
 *
 * S114 Wave 3 — Integration test for the email-OTP disable REQUEST surface
 * (S113 landed). Closes the first half of carry-NEW-S113-email-otp-disable-
 * integration-test.
 *
 * Coverage (one happy-path test exercising the request-phase lifecycle):
 *
 *   - Pre-condition: user with twoFactorEnabledAt set (enrolled).
 *   - Call: requestDisableEmailOtpAction with mocked Turnstile siteverify
 *     + mocked checkForceReauthRateLimit (allowed) + mocked send helper.
 *   - Assert (against the throwaway DB via raw mysql2):
 *     (a) account_security_tokens row INSERTED with kind='email_otp_disable',
 *         token_hash matches the helper-mock-captured plaintext via
 *         hashAccountSecurityToken, expires_at in the future, user_id =
 *         subject.
 *     (b) audit_log row at action_type='user.two_factor.email_otp.
 *         disable_requested' with target_id = subject.id + payload excludes
 *         the plaintext token (LOAD-BEARING anti-leak guarantee).
 *     (c) sendEmailOtpDisableConfirmEmail called once with the right userId
 *         + userEmail + confirmTokenPlaintext + expiresAt.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

import { hashAccountSecurityToken } from '@client/shared';
import { setupIntegrationTestDb, insertSyntheticUser } from '@/test-utils/server-action-harness';
import type { IntegrationTestDb } from '@/test-utils/server-action-harness';

const mocks = vi.hoisted(() => ({
  requireSignedInUser: vi.fn(),
  checkForceReauthRateLimit: vi.fn(),
  sendEmailOtpDisableConfirmEmail: vi.fn(),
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

vi.mock('@/lib/rate-limit/force-reauth-rate-limit', () => ({
  checkForceReauthRateLimit: (opts: unknown) => mocks.checkForceReauthRateLimit(opts),
}));

vi.mock('./_lib/send-email-otp-disable-confirm-email', () => ({
  sendEmailOtpDisableConfirmEmail: (opts: unknown) => mocks.sendEmailOtpDisableConfirmEmail(opts),
}));

let harness: IntegrationTestDb;
const originalFetch = global.fetch;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('2fa-email-otp-disable-request');
});

afterAll(async () => {
  await harness.cleanup();
  global.fetch = originalFetch;
});

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TURNSTILE_SECRET_KEY = 'turnstile-test-secret';
  mocks.checkForceReauthRateLimit.mockResolvedValue({
    ok: true,
    kind: 'allowed',
    count: 1,
    remaining: 4,
  });
  mocks.sendEmailOtpDisableConfirmEmail.mockResolvedValue({
    providerMessageId: 'resend-msg-id-s114-disable-req',
  });
  global.fetch = vi.fn(async () => ({
    json: async () => ({ success: true, action: 'email_otp_disable_request' }),
  })) as unknown as typeof fetch;
});

describe('requestDisableEmailOtpAction — integration', () => {
  it('happy path: INSERTs account_security_tokens row + audit row + invokes send helper with plaintext (audit excludes plaintext)', async () => {
    const user = await insertSyntheticUser(harness.conn, {
      email: 'email-otp-disable-req@s114.local',
      role: 'client_user',
    });
    // Mark user as 2FA-enrolled (action's pre-condition).
    await harness.conn.execute(`UPDATE users SET two_factor_enabled_at = NOW(3) WHERE id = ?`, [
      user.id,
    ]);

    mocks.requireSignedInUser.mockResolvedValue({
      id: user.id,
      email: user.email,
      name: user.name,
      role: 'client_user',
    });

    const { requestDisableEmailOtpAction } = await import('./actions');

    const fd = new FormData();
    fd.set('cf-turnstile-response', 'turnstile-test-token');
    const result = await requestDisableEmailOtpAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'disable_requested') {
      throw new Error(`expected disable_requested, got ${JSON.stringify(result)}`);
    }
    expect(result.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Capture the plaintext token passed to the send-email helper mock.
    expect(mocks.sendEmailOtpDisableConfirmEmail).toHaveBeenCalledTimes(1);
    const sendArgs = mocks.sendEmailOtpDisableConfirmEmail.mock.calls[0]![0] as {
      userId: number;
      userEmail: string;
      userName: string;
      confirmTokenPlaintext: string;
      expiresAt: Date;
      requestedIp: string | null;
    };
    expect(sendArgs.userId).toBe(user.id);
    expect(sendArgs.userEmail).toBe(user.email);
    expect(typeof sendArgs.confirmTokenPlaintext).toBe('string');
    expect(sendArgs.confirmTokenPlaintext.length).toBeGreaterThan(0);
    expect(sendArgs.expiresAt).toBeInstanceOf(Date);
    const PLAINTEXT_TOKEN = sendArgs.confirmTokenPlaintext;
    const EXPECTED_HASH = hashAccountSecurityToken(PLAINTEXT_TOKEN);

    // account_security_tokens row INSERTED with kind='email_otp_disable'.
    const [tokenRows] = (await harness.conn.execute(
      `SELECT id, token_hash, user_id, kind, request_source, requested_ip, issued_at, expires_at,
              redeemed_at
         FROM account_security_tokens WHERE user_id = ? ORDER BY id DESC LIMIT 1`,
      [user.id]
    )) as [
      Array<{
        id: number;
        token_hash: string;
        user_id: number;
        kind: string;
        request_source: string;
        requested_ip: string | null;
        issued_at: Date;
        expires_at: Date;
        redeemed_at: Date | null;
      }>,
      unknown,
    ];
    expect(tokenRows.length).toBe(1);
    const tokenRow = tokenRows[0]!;
    expect(tokenRow.kind).toBe('email_otp_disable');
    expect(tokenRow.request_source).toBe('self_service');
    expect(tokenRow.user_id).toBe(user.id);
    expect(tokenRow.token_hash).toBe(EXPECTED_HASH);
    expect(tokenRow.token_hash).not.toBe(PLAINTEXT_TOKEN);
    expect(tokenRow.token_hash).not.toContain(PLAINTEXT_TOKEN);
    expect(tokenRow.redeemed_at).toBeNull();
    expect(tokenRow.expires_at.getTime()).toBeGreaterThan(Date.now());

    // audit_log row at disable_requested EXCLUDES plaintext.
    const [auditRows] = (await harness.conn.execute(
      `SELECT action_type, payload_json FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'user.two_factor.email_otp.disable_requested'`,
      [user.id]
    )) as [Array<{ action_type: string; payload_json: Record<string, unknown> }>, unknown];
    expect(auditRows.length).toBe(1);
    const auditPayloadStr = JSON.stringify(auditRows[0]!.payload_json);
    expect(auditPayloadStr).not.toContain(PLAINTEXT_TOKEN);
    expect(auditRows[0]!.payload_json).toMatchObject({
      userId: user.id,
      userEmail: user.email,
      accountSecurityTokenId: tokenRow.id,
    });
  });
});
