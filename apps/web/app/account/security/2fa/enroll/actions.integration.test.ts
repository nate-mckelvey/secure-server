/**
 * apps/web/app/account/security/2fa/enroll/actions.integration.test.ts
 *
 * S111 Wave 4 test #4 — `verifyTwoFactorEnrollmentAction` (S98 / PRODUCTION-
 * CANONICAL 2FA enrollment class at N=4 per memory composition).
 *
 * The LOAD-BEARING invariant this surface defends (per the action's own
 * codification at apps/web/app/account/security/2fa/enroll/actions.ts:
 * 289-295): the audit_log payload_json MUST NOT contain the plaintext
 * base32 secret OR any plaintext recovery code substring. The unit-test
 * counterpart asserts this against mocked DB writes; this integration
 * test asserts against a REAL audit_log row landed via the real
 * `@/lib/audit-log` + `@client/db` stack.
 *
 * Coverage (one focused happy-path test — secondary error branches are
 * covered by the unit-test counterpart at actions.test.ts):
 *
 *   1. Verify-enrollment happy path against a real DB writes:
 *      - users.twoFactorEnabledAt flipped to a timestamp
 *      - user_2fa_secrets row with active=1 + encrypted_secret bytes
 *        (NOT the base32 plaintext)
 *      - user_2fa_recovery_codes batch (10 rows) — each row's code_hash
 *        is the SHA-256 of the normalized plaintext (NOT the plaintext)
 *      - audit_log row at action_type='user.two_factor.enrolled' with
 *        payload that excludes plaintext secret + plaintext codes
 *
 * Mock surface:
 *
 *   - global.fetch — Turnstile siteverify endpoint mock (returns success).
 *     Action calls Cloudflare; we don't want to.
 *   - @/lib/rate-limit/totp-rate-limit — return {ok: true} so the
 *     verify path proceeds without standing up Redis.
 *   - @/lib/auth-helpers.requireSignedInUser — returns the synthetic user
 *     row we inserted via the harness.
 *   - @sentry/nextjs — silent.
 *   - @client/shared.verifyTotpCode — overridden to return {valid: true}
 *     so we don't need to derive a current valid TOTP code from a freshly-
 *     minted secret. The TOTP verification math is well-tested upstream
 *     (otplib); the surface we're integration-testing is the post-verify
 *     persistence + audit_log payload shape.
 *
 *   ENV (set in beforeEach):
 *     - TOTP_ENCRYPTION_KEY — 64-hex (32-byte) key for the real encrypt() path
 *     - TURNSTILE_SECRET_KEY — non-empty so the action's siteverify path runs
 *       (the fetch mock then returns success)
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomBytes } from 'node:crypto';

import { setupIntegrationTestDb, insertSyntheticUser } from '@/test-utils/server-action-harness';
import type { IntegrationTestDb } from '@/test-utils/server-action-harness';

const mocks = vi.hoisted(() => ({
  requireSignedInUser: vi.fn(),
  checkTotpEnrollVerifyRateLimit: vi.fn(),
  verifyTotpCode: vi.fn(),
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

vi.mock('@/lib/rate-limit/totp-rate-limit', () => ({
  checkTotpEnrollVerifyRateLimit: (opts: unknown) => mocks.checkTotpEnrollVerifyRateLimit(opts),
}));

vi.mock('@client/shared', async () => {
  const real = await vi.importActual<Record<string, unknown>>('@client/shared');
  return {
    ...real,
    // Override verifyTotpCode so we don't need to derive a real current
    // code from the freshly-minted secret. Everything else (encrypt /
    // generateRecoveryCodes / hashRecoveryCode / base32Decode / etc.) is
    // the REAL @client/shared so the persistence path is fully exercised.
    verifyTotpCode: (...args: unknown[]) => mocks.verifyTotpCode(...args),
  };
});

let harness: IntegrationTestDb;
const originalFetch = global.fetch;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('2fa-enroll-verify');
});

afterAll(async () => {
  await harness.cleanup();
  global.fetch = originalFetch;
});

beforeEach(() => {
  vi.clearAllMocks();
  // 32-byte BASE64-encoded encryption key — `loadTotpEncryptionKeyFromEnv`
  // at packages/shared/src/encryption.ts:242 expects base64 per the
  // documented contract (`openssl rand -base64 32`). The first draft of
  // this test used .toString('hex') which fails `decodeBase64Key` with
  // a trivially-decoded but wrong-length buffer → InvalidEncryptionKeyError
  // → TwoFactorMisconfiguredError → action returns {ok: false}.
  process.env.TOTP_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  process.env.TURNSTILE_SECRET_KEY = 'turnstile-test-secret';

  mocks.verifyTotpCode.mockReturnValue({ valid: true });
  mocks.checkTotpEnrollVerifyRateLimit.mockResolvedValue({
    ok: true,
    kind: 'allowed',
    count: 1,
    remaining: 4,
  });
  // Cloudflare siteverify mock — returns success for any token.
  global.fetch = vi.fn(async () => ({
    json: async () => ({ success: true, action: 'totp_enroll_verify' }),
  })) as unknown as typeof fetch;
});

describe('verifyTwoFactorEnrollmentAction — integration (plaintext-leak guard)', () => {
  it('happy path writes encrypted secret + recovery code hashes + audit row WITHOUT plaintext leakage', async () => {
    const user = await insertSyntheticUser(harness.conn, {
      email: 'twofa-user@s111.local',
      role: 'client_user',
    });

    mocks.requireSignedInUser.mockResolvedValue({
      id: user.id,
      email: user.email,
      name: user.name,
      role: 'client_user',
    });

    const { verifyTwoFactorEnrollmentAction } = await import('./actions');

    // Realistic base32 secret shape — 32 chars of [A-Z2-7], matches the
    // /^[A-Z2-7]{16,128}$/ guard at actions.ts:183.
    const BASE32_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

    const fd = new FormData();
    fd.set('cf-turnstile-response', 'turnstile-test-token');
    fd.set('base32_secret', BASE32_SECRET);
    fd.set('code', '123456'); // verifyTotpCode is mocked to {valid:true}

    const result = await verifyTwoFactorEnrollmentAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (result.ok && result.kind === 'enrollment_verified') {
      expect(result.recoveryCodes).toHaveLength(10);
      // Each recovery code is a non-empty plaintext string — the test
      // captures them so the audit_log payload check below can confirm
      // they're NOT serialized into the row.
      for (const code of result.recoveryCodes) {
        expect(typeof code).toBe('string');
        expect(code.length).toBeGreaterThan(0);
      }
    } else {
      throw new Error(`expected enrollment_verified result, got ${JSON.stringify(result)}`);
    }

    // users.twoFactorEnabledAt flipped from NULL → timestamp.
    const [userRows] = (await harness.conn.execute(
      `SELECT two_factor_enabled_at FROM users WHERE id = ?`,
      [user.id]
    )) as [Array<{ two_factor_enabled_at: Date | null }>, unknown];
    expect(userRows[0]!.two_factor_enabled_at).toBeInstanceOf(Date);

    // user_2fa_secrets row inserted with disabled_at=NULL (the active-row
    // contract per the unique index `(userId, disabledAt)` at schema/
    // user_2fa_secrets.ts:97 — there is NO `active` column; the active
    // semantic is "disabled_at IS NULL"). encrypted_secret is varchar(512)
    // base64-encoded per encryption.ts:27-29; assert string + substring
    // exclusion (NOT Buffer).
    const [secretRows] = (await harness.conn.execute(
      `SELECT id, disabled_at, encrypted_secret, encryption_key_id FROM user_2fa_secrets
         WHERE user_id = ? ORDER BY id DESC LIMIT 1`,
      [user.id]
    )) as [
      Array<{
        id: number;
        disabled_at: Date | null;
        encrypted_secret: string;
        encryption_key_id: string;
      }>,
      unknown,
    ];
    expect(secretRows.length).toBe(1);
    expect(secretRows[0]!.disabled_at).toBeNull();
    expect(typeof secretRows[0]!.encrypted_secret).toBe('string');
    // LOAD-BEARING: the base64-encoded ciphertext must NOT contain the
    // base32 plaintext as a substring. AES-GCM output is base64-encoded
    // random bytes; matching a 32-char [A-Z2-7] substring is overwhelmingly
    // unlikely but this is the explicit guard.
    expect(secretRows[0]!.encrypted_secret).not.toContain(BASE32_SECRET);

    // user_2fa_recovery_codes batch (10 rows) inserted with hashed codes.
    const [codeRows] = (await harness.conn.execute(
      `SELECT code_hash FROM user_2fa_recovery_codes WHERE user_id = ?`,
      [user.id]
    )) as [Array<{ code_hash: string }>, unknown];
    expect(codeRows.length).toBe(10);
    // Each code_hash is a hex SHA-256 (64 hex chars).
    for (const r of codeRows) {
      expect(typeof r.code_hash).toBe('string');
      expect(r.code_hash).toMatch(/^[0-9a-f]{64}$/);
    }
    // No code_hash row should be the literal plaintext of any recovery code.
    if (result.ok && result.kind === 'enrollment_verified') {
      for (const plaintext of result.recoveryCodes) {
        for (const r of codeRows) {
          expect(r.code_hash).not.toBe(plaintext);
        }
      }
    }

    // audit_log row at user.two_factor.enrolled — LOAD-BEARING: payload
    // must NOT contain plaintext base32 secret OR any plaintext recovery
    // code substring.
    const [auditRows] = (await harness.conn.execute(
      `SELECT action_type, payload_json FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'user.two_factor.enrolled'`,
      [user.id]
    )) as [Array<{ action_type: string; payload_json: Record<string, unknown> }>, unknown];
    expect(auditRows.length).toBe(1);
    const payloadJsonStr = JSON.stringify(auditRows[0]!.payload_json);
    expect(payloadJsonStr).not.toContain(BASE32_SECRET);
    if (result.ok && result.kind === 'enrollment_verified') {
      for (const plaintext of result.recoveryCodes) {
        expect(payloadJsonStr).not.toContain(plaintext);
      }
    }

    // Positive-shape spot check on the audit payload.
    expect(auditRows[0]!.payload_json).toMatchObject({
      userId: user.id,
      userEmail: user.email,
      recoveryCodesCount: 10,
    });
    expect(typeof auditRows[0]!.payload_json.secretId).toBe('number');
    expect(typeof auditRows[0]!.payload_json.recoveryCodesBatchId).toBe('string');
  });
});
