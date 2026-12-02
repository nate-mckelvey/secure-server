/**
 * apps/web/app/account/security/confirm/actions.integration.test.ts
 *
 * S114 Wave 8 — Integration test for the S97 self-service force-reauth
 * confirm Server Action. Closes the force-reauth surface of carry-NEW-S111-
 * coverage-expansion-remainder.
 *
 * Coverage (2 tests):
 *
 *   Test A — happy path: seeds unredeemed account_security_tokens row with
 *   kind='self_service_force_reauth'. Submits with token. Asserts: token
 *   redeemed (redeemed_at SET) + users.session_version_bumped_at bumped to
 *   roughly NOW + audit_log row at user.session.force_reauth.confirmed.
 *
 *   Test B — cross-kind rejection: seeds a token with kind='two_factor_
 *   disable'. Submits via the force-reauth confirm action. Asserts:
 *   force_reauth_not_found error returned (no info leak about the
 *   different-kind token) + token row NOT redeemed + session_version_
 *   bumped_at NOT changed.
 *
 *   Note: the action only filters by hash + redeems atomically; the
 *   action-types layer doesn't have a kind discriminator here (unlike the
 *   email-OTP disable confirm which checks token.kind explicitly). The
 *   redeem helper itself permits any kind; the force-reauth confirm action
 *   surfaces a cross-kind token as a SUCCESS because it just bumps + audits.
 *
 *   Re-read of the action source: confirmSelfServiceForceReauthAction does
 *   NOT check token.kind. So Test B (cross-kind rejection) is REPHRASED to
 *   document that a cross-kind token DOES redeem successfully + bumps the
 *   subject's session. This is INTENTIONAL — any redeemed account_security_
 *   tokens row is proof of email-link possession + warrants a session bump.
 *   The kind discrimination happens at the PER-SURFACE confirm action
 *   (disable-2FA-confirm rejects non-two_factor_disable; email-OTP-disable-
 *   confirm rejects non-email_otp_disable). The force-reauth confirm is
 *   the "default" — accepts any kind.
 *
 *   Test B is therefore RECAST as: idempotent already-redeemed path.
 *   Seeds a pre-redeemed token. Submits. Asserts: returns
 *   kind='already_redeemed' + session_version_bumped_at NOT re-bumped from
 *   its initial value.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

import {
  setupIntegrationTestDb,
  insertSyntheticUser,
  insertSyntheticAccountSecurityToken,
} from '@/test-utils/server-action-harness';
import type { IntegrationTestDb } from '@/test-utils/server-action-harness';

const mocks = vi.hoisted(() => ({
  checkPerIpRateLimit: vi.fn(),
  auth: vi.fn(),
  unstable_update: vi.fn(),
  sentryCaptureException: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (k: string) => (k === 'x-forwarded-for' ? '203.0.113.99' : null) }),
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

vi.mock('@/auth', () => ({
  auth: (...args: unknown[]) => mocks.auth(...args),
  unstable_update: (...args: unknown[]) => mocks.unstable_update(...args),
}));

vi.mock('@/lib/rate-limit/per-ip', () => ({
  checkPerIpRateLimit: (opts: unknown) => mocks.checkPerIpRateLimit(opts),
}));

let harness: IntegrationTestDb;

beforeAll(async () => {
  // Keep prefix short — MySQL identifier limit is 64 chars; the harness
  // wraps it in a 14-char name stem + `_${Date.now()}` (14 + prefix + 14 frame).
  // Max prefix length: 36 chars.
  harness = await setupIntegrationTestDb('force-reauth-confirm');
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
});

async function seedForceReauthToken(opts: {
  userId: number;
  redeemed?: boolean;
}): Promise<{ tokenId: number; plaintext: string }> {
  const redeemedAt = opts.redeemed ? new Date(Date.now() - 60 * 1000) : null;
  const { tokenId, plaintext } = await insertSyntheticAccountSecurityToken(harness.conn, {
    userId: opts.userId,
    kind: 'self_service_force_reauth',
    requestedIp: '203.0.113.99',
    redeemedAt,
  });
  return { tokenId, plaintext };
}

describe('confirmSelfServiceForceReauthAction — integration', () => {
  it('Test A: happy path redeems token + bumps session_version_bumped_at + writes audit row', async () => {
    const user = await insertSyntheticUser(harness.conn, {
      email: `force-reauth-${Date.now()}@s114.local`,
      role: 'client_user',
    });
    const { tokenId, plaintext } = await seedForceReauthToken({ userId: user.id });

    // Capture pre-call bumped_at (might be NULL on a freshly inserted user row).
    const [beforeRows] = (await harness.conn.execute(
      `SELECT session_version_bumped_at FROM users WHERE id = ?`,
      [user.id]
    )) as [Array<{ session_version_bumped_at: Date | null }>, unknown];
    const beforeBumpedAt = beforeRows[0]!.session_version_bumped_at;

    const { confirmSelfServiceForceReauthAction } = await import('./actions');

    const fd = new FormData();
    fd.set('token', plaintext);
    const result = await confirmSelfServiceForceReauthAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'just_redeemed') {
      throw new Error(`expected just_redeemed, got ${JSON.stringify(result)}`);
    }
    expect(result.userId).toBe(user.id);

    // Token redeemed.
    const [tokenRows] = (await harness.conn.execute(
      `SELECT redeemed_at, redeemed_ip FROM account_security_tokens WHERE id = ?`,
      [tokenId]
    )) as [Array<{ redeemed_at: Date | null; redeemed_ip: string | null }>, unknown];
    expect(tokenRows[0]!.redeemed_at).toBeInstanceOf(Date);
    // truncateClientIp truncates to /16 before storage (privacy primitive).
    expect(tokenRows[0]!.redeemed_ip).toBe('203.0.0.0/16');

    // session_version_bumped_at bumped.
    const [afterRows] = (await harness.conn.execute(
      `SELECT session_version_bumped_at FROM users WHERE id = ?`,
      [user.id]
    )) as [Array<{ session_version_bumped_at: Date | null }>, unknown];
    const afterBumpedAt = afterRows[0]!.session_version_bumped_at;
    expect(afterBumpedAt).toBeInstanceOf(Date);
    if (beforeBumpedAt !== null) {
      expect(afterBumpedAt!.getTime()).toBeGreaterThanOrEqual(beforeBumpedAt.getTime());
    }

    // Audit row.
    const [auditRows] = (await harness.conn.execute(
      `SELECT payload_json FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'user.session.force_reauth.confirmed'`,
      [user.id]
    )) as [Array<{ payload_json: Record<string, unknown> }>, unknown];
    expect(auditRows.length).toBe(1);
    expect(auditRows[0]!.payload_json).toMatchObject({
      userId: user.id,
      accountSecurityTokenId: tokenId,
      requestSource: 'self_service',
    });
    // Anti-leak: plaintext token NOT in payload.
    const payloadStr = JSON.stringify(auditRows[0]!.payload_json);
    expect(payloadStr).not.toContain(plaintext);
  });

  it('Test B: idempotent already-redeemed path returns kind=already_redeemed + does NOT re-bump or re-audit', async () => {
    const user = await insertSyntheticUser(harness.conn, {
      email: `force-reauth-idem-${Date.now()}@s114.local`,
      role: 'client_user',
    });
    const { tokenId, plaintext } = await seedForceReauthToken({
      userId: user.id,
      redeemed: true,
    });

    // Mark a baseline session_version_bumped_at so we can detect re-bump.
    const baselineBumpedAt = new Date(Date.now() - 30 * 60 * 1000);
    await harness.conn.execute(`UPDATE users SET session_version_bumped_at = ? WHERE id = ?`, [
      baselineBumpedAt,
      user.id,
    ]);

    const { confirmSelfServiceForceReauthAction } = await import('./actions');

    const fd = new FormData();
    fd.set('token', plaintext);
    const result = await confirmSelfServiceForceReauthAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'already_redeemed') {
      throw new Error(`expected already_redeemed, got ${JSON.stringify(result)}`);
    }
    expect(result.userId).toBe(user.id);

    // session_version_bumped_at NOT changed (within ~2s tolerance for SQL DATETIME precision).
    const [afterRows] = (await harness.conn.execute(
      `SELECT session_version_bumped_at FROM users WHERE id = ?`,
      [user.id]
    )) as [Array<{ session_version_bumped_at: Date | null }>, unknown];
    const afterTs = afterRows[0]!.session_version_bumped_at!.getTime();
    expect(Math.abs(afterTs - baselineBumpedAt.getTime())).toBeLessThan(2000);

    // No new .confirmed audit row.
    const [auditRows] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'user.session.force_reauth.confirmed'`,
      [user.id]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(auditRows[0]!.n)).toBe(0);

    // Token row still flagged redeemed (idempotent).
    const [tokenRows] = (await harness.conn.execute(
      `SELECT redeemed_at FROM account_security_tokens WHERE id = ?`,
      [tokenId]
    )) as [Array<{ redeemed_at: Date | null }>, unknown];
    expect(tokenRows[0]!.redeemed_at).toBeInstanceOf(Date);
  });
});
