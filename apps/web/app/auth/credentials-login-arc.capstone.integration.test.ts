/**
 * apps/web/app/auth/credentials-login-arc.capstone.integration.test.ts
 *
 * S278 Path PE — credentials-login AUTHENTICATION arc END-TO-END CAPSTONE
 * (CI-only, real throwaway DB).
 *
 * WHY: the username/password Credentials provider + the S97-clone forgot/reset
 * flow are BUILT + adversarially hardened + DORMANT (behind
 * CREDENTIALS_LOGIN_ENABLED, unset in prod), but were
 * only ever exercised piece-by-piece with mocked deps (authorize-core.test.ts,
 * actions.test.ts, the DB-helper unit/integration tests). This is the first test
 * that drives the WHOLE security-critical login arc as ONE system against a real
 * DB — the genuinely-uncovered span ahead of the maintainer-gated go-live:
 *
 *   user + bcrypt credential
 *     → Credentials authorize() succeeds; wrong password fails CLOSED
 *     → a stored non-bcrypt (MD5) hash fails CLOSED and is never rewritten
 *     → forgot-password mints a single-use, hash-at-rest, time-bound reset token
 *     → reset sets a new bcrypt password + invalidates the token AND its siblings
 *     → authorize() succeeds on the new password and FAILS on the old
 *     → an expired / replayed / wrong-kind token is refused.
 *
 * Plus the DORMANCY locks: with the flag unset the provider is not registered
 * and both Server Actions refuse with NO DB effect.
 *
 * HARNESS: drives the REAL authorize CORE (wired to the real @client/db loaders +
 * real @client/shared verify/hash) + the REAL forgot/reset Server Actions,
 * mocking ONLY the boundaries (next/headers, Sentry, audit/security-event writers,
 * rate-limiters, and the Resend send wrapper — which we mock to CAPTURE the
 * plaintext token a real recipient would have received, so we can submit it to
 * the reset action). @client/db + @client/shared stay REAL against the throwaway DB.
 *
 * The clock is FROZEN (vi.useFakeTimers({toFake:['Date']}) — Date only, so the
 * real-DB awaits + bcrypt's setImmediate chunking stay on real timers) per
 * every expiry is computed relative to the
 * frozen NOW, so the token-lifecycle assertions are deterministic forever (no
 * absolute future date, no live-clock race). Gitleaks-safe: the seeder derives
 * every stored hash at runtime from a LOW-ENTROPY password — no hash literal in
 * source.
 *
 * Runs ONLY in the CI `Integration Tests` job (excluded from `pnpm test`; no local
 * MySQL). The actions return
 * serialized objects, NOT JSX, so NO globalThis.React shim is needed.
 */

import { createHash } from 'node:crypto';

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

import { setupIntegrationTestDb, type IntegrationTestDb } from '@/test-utils/server-action-harness';
import {
  seedBareLoginUser,
  insertSyntheticAccountSecurityToken,
  findCredentialsLoginAccountByEmail,
  persistCredentialsLoginFailure,
  resetCredentialsLoginFailures,
} from '@client/db';
import { verifyPasswordAgainstStoredHash, hashPasswordBcrypt } from '@client/shared';

import {
  authorizeCredentialsCore,
  type AuthorizeCredentialsDeps,
} from '@/lib/credentials-auth/authorize-core';
import { isCredentialsLoginEnabled } from '@/lib/credentials-auth/credentials-login-flag';
import { buildCredentialsProviderList } from '@/lib/credentials-auth/credentials-provider';
import { requestCredentialsPasswordResetAction } from '@/app/auth/forgot-password/actions';
import { resetCredentialsPasswordAction } from '@/app/auth/reset-password/actions';

// ---------------------------------------------------------------------------
// Boundary mocks (everything closed over goes inside vi.hoisted — footgun #11).
// ---------------------------------------------------------------------------

const mocks = vi.hoisted(() => ({
  /** Every plaintext reset token the (mocked) Resend wrapper would have emailed. */
  capturedResetPlaintexts: [] as string[],
  xForwardedFor: '203.0.113.40' as string | null,
}));

vi.mock('next/headers', () => ({
  headers: () => ({ get: (k: string) => (k === 'x-forwarded-for' ? mocks.xForwardedFor : null) }),
  cookies: () => ({ get: () => undefined }),
}));

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

vi.mock('@/lib/audit-log', () => ({ auditLog: vi.fn(async () => undefined) }));

vi.mock('@/lib/security-alerts', () => ({ sendSecurityAlert: vi.fn(async () => undefined) }));

vi.mock('@/lib/rate-limit/per-ip', () => ({
  checkPerIpRateLimit: vi.fn(async () => ({ ok: true, kind: 'allowed', count: 1, remaining: 29 })),
}));

vi.mock('@/lib/rate-limit/credentials-password-reset-rate-limit', () => ({
  checkCredentialsPasswordResetRateLimit: vi.fn(async () => ({
    ok: true,
    kind: 'allowed',
    count: 1,
    remaining: 4,
  })),
}));

// The Resend wrapper: capture the plaintext token instead of sending an email.
vi.mock('@/app/auth/forgot-password/_lib/send-password-reset-email', () => ({
  sendPasswordResetEmail: vi.fn(async (opts: { resetTokenPlaintext: string }) => {
    mocks.capturedResetPlaintexts.push(opts.resetTokenPlaintext);
    return { ok: true, providerMessageId: 'test-msg-id' };
  }),
}));

// ---------------------------------------------------------------------------
// Real authorize-core deps bundle (mirrors PROD_DEPS but with no-op event/audit
// writers + an always-allow rate limiter — the verify/persist arc is the
// system under test, against the real throwaway DB).
// ---------------------------------------------------------------------------

const authorizeDeps: AuthorizeCredentialsDeps = {
  findAccount: findCredentialsLoginAccountByEmail,
  verifyPassword: verifyPasswordAgainstStoredHash,
  persistFailure: persistCredentialsLoginFailure,
  resetFailures: resetCredentialsLoginFailures,
  checkRateLimit: async () => ({ ok: true, kind: 'allowed', count: 1, remaining: 29 }),
  recordSecurityEvent: async () => undefined,
  writeAudit: async () => undefined,
  now: () => new Date(),
};

function authorize(email: string, password: string) {
  return authorizeCredentialsCore(
    { email, password, xForwardedFor: '203.0.113.41' },
    authorizeDeps
  );
}

const NOW = new Date('2026-06-16T12:00:00.000Z');

let harness: IntegrationTestDb;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('credentials-login-arc');
});

afterAll(async () => {
  await harness.cleanup();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.capturedResetPlaintexts = [];
  mocks.xForwardedFor = '203.0.113.40';
  process.env.CREDENTIALS_LOGIN_ENABLED = '1';
  // Freeze the wall clock (Date only) so token expiry is deterministic.
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Local seeder — replaces the deleted @client/db seedMigratedLegacyLoginAccount
// fixture builder: a users row (via seedBareLoginUser) + a user_credentials
// row. hash_scheme is always 'bcrypt' (its only enum value); `format: 'md5'`
// stores an unsalted MD5 hash under it to prove an unsupported stored format
// fails closed. Hashes are derived at runtime from the LOW-ENTROPY password —
// no hash literal in source.
// ---------------------------------------------------------------------------

async function seedMigratedLegacyLoginAccount(
  conn: IntegrationTestDb['conn'],
  opts: {
    email: string;
    format: 'bcrypt' | 'md5';
    password: string;
    userDeletedAt?: Date;
  }
): Promise<{ userId: number; credentialId: number; email: string; passwordHash: string }> {
  const { userId, email } = await seedBareLoginUser(conn, {
    email: opts.email,
    userDeletedAt: opts.userDeletedAt ?? null,
  });
  const passwordHash =
    opts.format === 'md5'
      ? createHash('md5').update(opts.password).digest('hex')
      : await hashPasswordBcrypt(opts.password);
  const [result] = (await conn.execute(
    `INSERT INTO user_credentials
       (user_id, password_hash, hash_scheme, imported_from_legacy_at, created_at, updated_at)
     VALUES (?, ?, 'bcrypt', NOW(3), NOW(3), NOW(3))`,
    [userId, passwordHash]
  )) as unknown as [{ insertId: number }, unknown];
  return { userId, credentialId: result.insertId, email, passwordHash };
}

// ---------------------------------------------------------------------------
// Small DB helpers (read-only assertions against the real throwaway DB).
// ---------------------------------------------------------------------------

async function loadCredentialRow(credentialId: number) {
  const [rows] = (await harness.conn.execute(
    `SELECT hash_scheme, password_hash, failed_attempt_count, locked_until
       FROM user_credentials WHERE id = ?`,
    [credentialId]
  )) as unknown as [
    Array<{
      hash_scheme: string;
      password_hash: string;
      failed_attempt_count: number;
      locked_until: Date | null;
    }>,
    unknown,
  ];
  return rows[0]!;
}

async function loadResetTokenRow(userId: number) {
  const [rows] = (await harness.conn.execute(
    `SELECT id, redeemed_at, expires_at FROM account_security_tokens
       WHERE user_id = ? AND kind = 'credentials_password_reset' ORDER BY id ASC`,
    [userId]
  )) as unknown as [Array<{ id: number; redeemed_at: Date | null; expires_at: Date }>, unknown];
  return rows;
}

function resetFormData(token: string, password: string): FormData {
  const fd = new FormData();
  fd.set('token', token);
  fd.set('password', password);
  fd.set('passwordConfirm', password);
  return fd;
}

// ===========================================================================

describe('credentials-login arc capstone — DORMANCY (flag unset)', () => {
  it('flag unset ⇒ provider NOT registered + both Server Actions refuse with NO DB effect', async () => {
    delete process.env.CREDENTIALS_LOGIN_ENABLED;

    // 1. The flag + provider list are pure dormancy gates.
    expect(isCredentialsLoginEnabled({})).toBe(false);
    expect(buildCredentialsProviderList({})).toEqual([]);

    // Seed a real account so "no DB effect" is meaningful (a row exists to NOT touch).
    const acct = await seedMigratedLegacyLoginAccount(harness.conn, {
      email: 'dormant@client-pe-test.invalid',
      format: 'bcrypt',
      password: 'dormant-pw-3',
    });

    // 2. forgot-password action refuses (dormancy) — no token minted, no email.
    const fd = new FormData();
    fd.set('email', acct.email);
    const forgot = await requestCredentialsPasswordResetAction(undefined, fd);
    expect(forgot.ok).toBe(false);
    expect((forgot as { name: string }).name).toBe('PasswordResetUnavailableError');
    expect(mocks.capturedResetPlaintexts).toHaveLength(0);
    expect(await loadResetTokenRow(acct.userId)).toHaveLength(0);

    // 3. reset-password action refuses (dormancy) — credential untouched.
    const reset = await resetCredentialsPasswordAction(
      undefined,
      resetFormData('any-token', 'should-not-apply-9')
    );
    expect(reset.ok).toBe(false);
    expect((reset as { name: string }).name).toBe('ResetPasswordUnavailableError');
    const row = await loadCredentialRow(acct.credentialId);
    expect(row.hash_scheme).toBe('bcrypt');
    // The original bcrypt hash is intact (no reset write happened).
    expect(row.password_hash).toBe(acct.passwordHash);
  });
});

describe('credentials-login arc capstone — sign-in', () => {
  it('bcrypt login succeeds; wrong password fails closed + counts the failure', async () => {
    const acct = await seedMigratedLegacyLoginAccount(harness.conn, {
      email: 'arc-login@client-pe-test.invalid',
      format: 'bcrypt',
      password: 'pe-login-pw-7',
    });

    // 1. Sign in with the password → Google-shape user.
    const user = await authorize(acct.email, 'pe-login-pw-7');
    expect(user).toMatchObject({ id: String(acct.userId), email: acct.email });

    // 2. A successful sign-in never rewrites the stored hash.
    const afterLogin = await loadCredentialRow(acct.credentialId);
    expect(afterLogin.hash_scheme).toBe('bcrypt');
    expect(afterLogin.password_hash).toBe(acct.passwordHash);

    // 3. Wrong password fails CLOSED + increments the failure counter.
    const denied = await authorize(acct.email, 'wrong-password');
    expect(denied).toBeNull();
    const afterWrong = await loadCredentialRow(acct.credentialId);
    expect(afterWrong.failed_attempt_count).toBe(1);
    expect(afterWrong.locked_until).toBeNull();
  });

  it('a stored MD5 hash fails closed even with the correct password and is never rewritten', async () => {
    const acct = await seedMigratedLegacyLoginAccount(harness.conn, {
      email: 'arc-md5@client-pe-test.invalid',
      format: 'md5',
      password: 'pe-legacy-pw-7',
    });
    expect(await authorize(acct.email, 'pe-legacy-pw-7')).toBeNull();
    const row = await loadCredentialRow(acct.credentialId);
    expect(row.password_hash).toBe(acct.passwordHash);
    expect(row.failed_attempt_count).toBe(0);
  });

  it('a soft-deleted user fails closed even with the correct password', async () => {
    const acct = await seedMigratedLegacyLoginAccount(harness.conn, {
      email: 'arc-deleted@client-pe-test.invalid',
      format: 'bcrypt',
      password: 'deleted-pw-5',
      userDeletedAt: NOW,
    });
    expect(await authorize(acct.email, 'deleted-pw-5')).toBeNull();
    // No reset/counter write on a deleted-user deny.
    const row = await loadCredentialRow(acct.credentialId);
    expect(row.failed_attempt_count).toBe(0);
  });
});

describe('credentials-login arc capstone — forgot → reset → re-login', () => {
  it('forgot mints a single-use time-bound token; reset rotates the password + invalidates siblings', async () => {
    const acct = await seedMigratedLegacyLoginAccount(harness.conn, {
      email: 'arc-reset@client-pe-test.invalid',
      format: 'bcrypt',
      password: 'old-pw-11',
    });

    // Sanity: the old password authenticates before the reset.
    expect(await authorize(acct.email, 'old-pw-11')).not.toBeNull();

    // 1. Two forgot-password requests → two outstanding tokens (hash-at-rest,
    //    1-hour expiry). The mock captures the plaintext each would have emailed.
    const fd = new FormData();
    fd.set('email', acct.email);
    expect((await requestCredentialsPasswordResetAction(undefined, fd)).ok).toBe(true);
    expect((await requestCredentialsPasswordResetAction(undefined, fd)).ok).toBe(true);
    expect(mocks.capturedResetPlaintexts).toHaveLength(2);

    const tokens = await loadResetTokenRow(acct.userId);
    expect(tokens).toHaveLength(2);
    // Hash-at-rest + time-bound: both rows are unredeemed and expire in 1 hour.
    for (const t of tokens) {
      expect(t.redeemed_at).toBeNull();
      expect(t.expires_at.getTime()).toBe(NOW.getTime() + 60 * 60 * 1000);
    }
    const [token1Plain, token2Plain] = mocks.capturedResetPlaintexts;

    // 2. Redeem the SECOND token to set a new bcrypt password.
    const reset = await resetCredentialsPasswordAction(
      undefined,
      resetFormData(token2Plain!, 'new-pw-22')
    );
    expect(reset).toEqual({ ok: true, kind: 'password_updated' });

    const afterReset = await loadCredentialRow(acct.credentialId);
    expect(afterReset.hash_scheme).toBe('bcrypt');
    expect(afterReset.password_hash).not.toBe(acct.passwordHash); // rotated
    expect(
      await verifyPasswordAgainstStoredHash({
        password: 'new-pw-22',
        storedHash: afterReset.password_hash,
      })
    ).toMatchObject({ ok: true });

    // 3. The new password authenticates; the old one fails closed.
    expect(await authorize(acct.email, 'new-pw-22')).not.toBeNull();
    expect(await authorize(acct.email, 'old-pw-11')).toBeNull();

    // 4. Single-use: replaying token2 is refused (already redeemed) and does NOT
    //    re-set the password.
    const replay = await resetCredentialsPasswordAction(
      undefined,
      resetFormData(token2Plain!, 'attacker-pw-9')
    );
    expect(replay.ok).toBe(false);
    expect((replay as { name: string }).name).toBe('ResetPasswordInvalidLinkError');
    expect(await authorize(acct.email, 'new-pw-22')).not.toBeNull(); // unchanged
    expect(await authorize(acct.email, 'attacker-pw-9')).toBeNull();

    // 5. Sibling invalidation: token1 was soft-invalidated by the reset → refused.
    const sibling = await resetCredentialsPasswordAction(
      undefined,
      resetFormData(token1Plain!, 'sibling-pw-4')
    );
    expect(sibling.ok).toBe(false);
    expect((sibling as { name: string }).name).toBe('ResetPasswordInvalidLinkError');
    expect(await authorize(acct.email, 'sibling-pw-4')).toBeNull();
  });
});

describe('credentials-login arc capstone — token abuse is refused', () => {
  it('an EXPIRED reset token is refused and does not rotate the password', async () => {
    const acct = await seedMigratedLegacyLoginAccount(harness.conn, {
      email: 'arc-expired@client-pe-test.invalid',
      format: 'bcrypt',
      password: 'keep-pw-8',
    });
    // Mint a credentials_password_reset token that expired 60s ago (relative to
    // the frozen NOW — self-anchored, never a stale absolute date).
    const expired = await insertSyntheticAccountSecurityToken(harness.conn, {
      userId: acct.userId,
      kind: 'credentials_password_reset',
      expiresAt: new Date(NOW.getTime() - 60_000),
    });
    const reset = await resetCredentialsPasswordAction(
      undefined,
      resetFormData(expired.plaintext, 'should-not-apply-7')
    );
    expect(reset.ok).toBe(false);
    expect((reset as { name: string }).name).toBe('ResetPasswordInvalidLinkError');
    expect(await authorize(acct.email, 'keep-pw-8')).not.toBeNull();
    expect(await authorize(acct.email, 'should-not-apply-7')).toBeNull();
  });

  it('a WRONG-KIND token (cross-enum) is refused and does not rotate the password', async () => {
    const acct = await seedMigratedLegacyLoginAccount(harness.conn, {
      email: 'arc-wrongkind@client-pe-test.invalid',
      format: 'bcrypt',
      password: 'keep-pw-6',
    });
    // A valid, unexpired token of a DIFFERENT kind at this user.
    const foreign = await insertSyntheticAccountSecurityToken(harness.conn, {
      userId: acct.userId,
      kind: 'self_service_force_reauth',
      expiresAt: new Date(NOW.getTime() + 60 * 60 * 1000),
    });
    const reset = await resetCredentialsPasswordAction(
      undefined,
      resetFormData(foreign.plaintext, 'should-not-apply-2')
    );
    expect(reset.ok).toBe(false);
    expect((reset as { name: string }).name).toBe('ResetPasswordInvalidLinkError');
    expect(await authorize(acct.email, 'keep-pw-6')).not.toBeNull();
    expect(await authorize(acct.email, 'should-not-apply-2')).toBeNull();
  });
});
