/**
 * apps/web/app/admin/users/admin-force-disable-2fa.actions.integration.test.ts
 *
 * S114 Wave 6 — Integration test for the S100/S113 8-step admin force-disable
 * 2FA Server Action. Closes the admin-surface remainder of carry-NEW-S111-
 * coverage-expansion-remainder.
 *
 * Coverage (one focused happy-path test exercising all 8 cascade steps):
 *
 *   Steps 1-6: clears ALL 2FA-class members (TOTP secret soft-delete + unused
 *   recovery codes + ALL webauthn + ALL trusted devices + ALL push + ALL
 *   email-OTP).
 *   Steps 7-8: flip users.twoFactorEnabledAt=NULL + bump session_version_
 *   bumped_at (atomic UPDATE).
 *
 *   Asserts (against the throwaway DB):
 *     - user_2fa_secrets row got disabled_at set
 *     - user_2fa_recovery_codes rows: ONLY the unused codes got deleted
 *       (forensic preservation of used codes — different from GDPR which
 *       deletes ALL recovery codes per S99 Q4)
 *     - user_2fa_webauthn_credentials / user_trusted_devices /
 *       user_2fa_push_subscriptions / user_2fa_email_otp_secrets all CLEARED
 *     - users.twoFactorEnabledAt = NULL + session_version_bumped_at SET
 *     - audit_log row at action_type='admin.user.force_disable_2fa.started'
 *     - audit_log row at action_type='admin.user.force_disable_2fa.completed'
 *       with payload.deletedEmailOtpCodes = 3 (S113-extended field)
 *     - Sentry breadcrumb at WARNING level
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

import {
  setupIntegrationTestDb,
  insertSyntheticUser,
  insertSyntheticFounder,
  insertSyntheticTotpEnrollment,
  insertSyntheticRecoveryCodes,
  insertSyntheticWebauthnCredential,
  insertSyntheticTrustedDevice,
  insertSyntheticPushSubscription,
  insertSyntheticEmailOtpSecret,
} from '@/test-utils/server-action-harness';
import type { IntegrationTestDb } from '@/test-utils/server-action-harness';

const mocks = vi.hoisted(() => ({
  requireFounder: vi.fn(),
  sentryCaptureException: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: () => null }),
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
  requireFounder: (...args: unknown[]) => mocks.requireFounder(...args),
}));

let harness: IntegrationTestDb;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('admin-force-disable-2fa');
});

afterAll(async () => {
  await harness.cleanup();
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('adminForceDisable2faAction — integration', () => {
  it('happy path runs all 8 cascade steps against a non-founder enrolled user', async () => {
    const founder = await insertSyntheticFounder(harness.conn, {
      email: `founder-s114-w6-${Date.now()}@s114.local`,
    });
    const subject = await insertSyntheticUser(harness.conn, {
      email: `subject-s114-w6-${Date.now()}@s114.local`,
      role: 'client_user',
    });
    // Mark subject as 2FA-enrolled.
    await harness.conn.execute(`UPDATE users SET two_factor_enabled_at = NOW(3) WHERE id = ?`, [
      subject.id,
    ]);

    mocks.requireFounder.mockResolvedValue({
      id: founder.id,
      email: founder.email,
      name: founder.name,
      role: 'founder',
    });

    // Step 1 — TOTP secret.
    const { secretId: totpSecretId } = await insertSyntheticTotpEnrollment(harness.conn, {
      userId: subject.id,
    });

    // Step 2 — 10 recovery codes (8 unused, 2 used).
    const { usedCodeIds, unusedCodeIds } = await insertSyntheticRecoveryCodes(harness.conn, {
      userId: subject.id,
      count: 10,
      usedCount: 2,
    });

    // Step 3 — 2 webauthn credentials.
    for (let i = 0; i < 2; i++) {
      await insertSyntheticWebauthnCredential(harness.conn, {
        userId: subject.id,
        deviceName: `Dev${i}`,
      });
    }

    // Step 4 — 3 trusted devices.
    for (let i = 0; i < 3; i++) {
      await insertSyntheticTrustedDevice(harness.conn, {
        userId: subject.id,
        deviceName: `TD${i}`,
      });
    }

    // Step 5 — 1 push subscription.
    await insertSyntheticPushSubscription(harness.conn, {
      userId: subject.id,
      deviceName: 'iPhone',
    });

    // Step 6 — 3 email-OTP secret rows.
    for (let i = 0; i < 3; i++) {
      await insertSyntheticEmailOtpSecret(harness.conn, {
        userId: subject.id,
        userEmail: subject.email,
      });
    }

    const { adminForceDisable2faAction } = await import('./actions');

    const fd = new FormData();
    fd.set('userId', String(subject.id));
    fd.set('typeConfirm', subject.email);
    fd.set('requestSource', 'support_ticket');
    fd.set('requestReference', 'S114 Wave 6 integration test ticket SUPPORT-114-W6');

    const result = await adminForceDisable2faAction(null, fd);

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error(`expected ok=true, got ${JSON.stringify(result)}`);
    }

    // Step 1: TOTP secret soft-deleted.
    const [totpRows] = (await harness.conn.execute(
      `SELECT disabled_at FROM user_2fa_secrets WHERE id = ?`,
      [totpSecretId]
    )) as [Array<{ disabled_at: Date | null }>, unknown];
    expect(totpRows[0]!.disabled_at).toBeInstanceOf(Date);

    // Step 2: UNUSED recovery codes deleted; used codes PRESERVED (forensic).
    if (unusedCodeIds.length > 0) {
      const [unusedRows] = (await harness.conn.execute(
        `SELECT COUNT(*) AS n FROM user_2fa_recovery_codes
           WHERE id IN (${unusedCodeIds.map(() => '?').join(',')})`,
        unusedCodeIds
      )) as [Array<{ n: number }>, unknown];
      expect(Number(unusedRows[0]!.n)).toBe(0);
    }
    if (usedCodeIds.length > 0) {
      const [usedRows] = (await harness.conn.execute(
        `SELECT COUNT(*) AS n FROM user_2fa_recovery_codes
           WHERE id IN (${usedCodeIds.map(() => '?').join(',')})`,
        usedCodeIds
      )) as [Array<{ n: number }>, unknown];
      expect(Number(usedRows[0]!.n)).toBe(usedCodeIds.length);
    }

    // Steps 3-6: all 2FA-class member rows hard-deleted.
    const [webauthnCount] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM user_2fa_webauthn_credentials WHERE user_id = ?`,
      [subject.id]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(webauthnCount[0]!.n)).toBe(0);

    const [trustedCount] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM user_trusted_devices WHERE user_id = ?`,
      [subject.id]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(trustedCount[0]!.n)).toBe(0);

    const [pushCount] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM user_2fa_push_subscriptions WHERE user_id = ?`,
      [subject.id]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(pushCount[0]!.n)).toBe(0);

    const [otpCount] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM user_2fa_email_otp_secrets WHERE user_id = ?`,
      [subject.id]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(otpCount[0]!.n)).toBe(0);

    // Steps 7-8: flip + bump.
    const [userRows] = (await harness.conn.execute(
      `SELECT two_factor_enabled_at, session_version_bumped_at FROM users WHERE id = ?`,
      [subject.id]
    )) as [
      Array<{ two_factor_enabled_at: Date | null; session_version_bumped_at: Date | null }>,
      unknown,
    ];
    expect(userRows[0]!.two_factor_enabled_at).toBeNull();
    expect(userRows[0]!.session_version_bumped_at).toBeInstanceOf(Date);

    // .started + .completed audit rows landed; .completed carries the
    // S113-extended deletedEmailOtpCodes field.
    const [auditRows] = (await harness.conn.execute(
      `SELECT action_type, payload_json FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type LIKE 'admin.user.force_disable_2fa.%'
         ORDER BY id ASC`,
      [subject.id]
    )) as [Array<{ action_type: string; payload_json: Record<string, unknown> }>, unknown];
    const actionTypes = auditRows.map((r) => r.action_type);
    expect(actionTypes).toContain('admin.user.force_disable_2fa.started');
    expect(actionTypes).toContain('admin.user.force_disable_2fa.completed');

    const completedRow = auditRows.find(
      (r) => r.action_type === 'admin.user.force_disable_2fa.completed'
    );
    expect(completedRow!.payload_json).toMatchObject({
      transitionKind: 'admin_force_disable_2fa',
      userId: subject.id,
      userEmail: subject.email,
      deletedRecoveryCodes: 8,
      deletedWebauthnCredentials: 2,
      deletedTrustedDevices: 3,
      deletedPushSubscriptions: 1,
      deletedEmailOtpCodes: 3,
      requestSource: 'support_ticket',
      requestedByUserId: founder.id,
    });

    // WARNING-level Sentry breadcrumb.
    const warningBreadcrumb = mocks.sentryAddBreadcrumb.mock.calls.find(
      (call) =>
        (call[0] as { message?: string; level?: string }).message?.startsWith(
          'admin.user.force_disable_2fa.completed'
        ) && (call[0] as { level?: string }).level === 'warning'
    );
    expect(warningBreadcrumb).toBeDefined();
  });
});
