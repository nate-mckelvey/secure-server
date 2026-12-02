/**
 * apps/web/app/admin/users/admin-set-password-arc.integration.test.ts
 *
 * S299 — TEAM SET-PASSWORD arc END-TO-END (CI-only, real throwaway DB).
 *
 * WHY: the founder-gated admin set-password path is the last code blocker
 * before credentials login can go live for the team (Google-only, no
 * user_credentials row). The action's web-auth gating is unit-tested
 * (admin-set-password.actions.test.ts); this test drives the genuinely-
 * uncovered span — the credential WRITE composed with the REAL authorize core
 * against a real DB:
 *
 *   bare Google-only user (NO credential row)
 *     → setUserPasswordCore stages a clean bcrypt credential (created:true)
 *     → the REAL authorize core signs in with it and FAILS CLOSED on a
 *       wrong password
 *     → re-set ROTATES (created:false): old password fails, new works
 *     → an outstanding credentials_password_reset token is INVALIDATED on set
 *     → a malformed password fails closed with NO credential row created.
 *
 * HARNESS: drives the PURE setUserPasswordCore wired to the REAL @client/db
 * writer (upsertUserCredentialBcrypt) + REAL @client/shared hash + REAL token
 * invalidator, plus the REAL authorizeCredentialsCore (real loaders +
 * verify) — mirroring the S278 capstone. No boundary mocks: the core
 * makes ZERO observability calls and the authorize deps are no-op writers
 * supplied inline. @client/db + @client/shared stay REAL against the throwaway DB.
 *
 * Clock FROZEN (Date only — bcrypt's setImmediate chunking stays on real
 * timers) so the token-expiry assertion
 * is deterministic. Gitleaks-safe: every password is a LOW-ENTROPY fixture and
 * the stored hash is derived at runtime.
 *
 * Runs ONLY in the CI `Integration Tests` job (no local MySQL). No JSX returned ⇒ no globalThis.React.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

import { setupIntegrationTestDb, type IntegrationTestDb } from '@/test-utils/server-action-harness';
import {
  seedBareLoginUser,
  insertSyntheticAccountSecurityToken,
  findCredentialsLoginAccountByEmail,
  persistCredentialsLoginFailure,
  resetCredentialsLoginFailures,
  upsertUserCredentialBcrypt,
  expireOutstandingAccountSecurityTokensForUser,
} from '@client/db';
import {
  verifyPasswordAgainstStoredHash,
  hashPasswordBcrypt,
  CREDENTIALS_PASSWORD_RESET_TOKEN_KIND,
} from '@client/shared';

import {
  setUserPasswordCore,
  type SetUserPasswordDeps,
} from '@/lib/credentials-auth/set-password-core';
import {
  authorizeCredentialsCore,
  type AuthorizeCredentialsDeps,
} from '@/lib/credentials-auth/authorize-core';

// ---------------------------------------------------------------------------
// Real deps bundles (no boundary mocks — the credential arc IS the SUT).
// ---------------------------------------------------------------------------

const setPasswordDeps: SetUserPasswordDeps = {
  hashPassword: hashPasswordBcrypt,
  upsertCredential: upsertUserCredentialBcrypt,
  expireResetTokens: ({ userId, now }) =>
    expireOutstandingAccountSecurityTokensForUser({
      userId,
      kind: CREDENTIALS_PASSWORD_RESET_TOKEN_KIND,
      excludeTokenId: 0, // no real token has id 0 → expire ALL outstanding
      now,
    }),
  now: () => new Date(),
};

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

function setPassword(userId: number, password: string) {
  return setUserPasswordCore({ userId, password, passwordConfirm: password }, setPasswordDeps);
}

const NOW = new Date('2026-06-21T12:00:00.000Z');

let harness: IntegrationTestDb;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('admin-set-password-arc');
});

afterAll(async () => {
  await harness.cleanup();
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Read-only assertions against the real throwaway DB.
// ---------------------------------------------------------------------------

async function loadCredentialRow(userId: number) {
  const [rows] = (await harness.conn.execute(
    `SELECT hash_scheme, imported_from_legacy_at, failed_attempt_count, locked_until
       FROM user_credentials WHERE user_id = ?`,
    [userId]
  )) as unknown as [
    Array<{
      hash_scheme: string;
      imported_from_legacy_at: Date | null;
      failed_attempt_count: number;
      locked_until: Date | null;
    }>,
    unknown,
  ];
  return rows[0] ?? null;
}

async function loadResetToken(id: number) {
  const [rows] = (await harness.conn.execute(
    `SELECT id, redeemed_at, expires_at FROM account_security_tokens WHERE id = ?`,
    [id]
  )) as unknown as [Array<{ id: number; redeemed_at: Date | null; expires_at: Date }>, unknown];
  return rows[0] ?? null;
}

// ===========================================================================

describe('admin set-password arc — provision a first password for a Google-only user', () => {
  it('stages a clean bcrypt credential the real authorize core signs in with; wrong pw fails closed', async () => {
    const user = await seedBareLoginUser(harness.conn, { role: 'operator' });

    // Pre-state: no credential row → no account → authorize denies.
    const before = await findCredentialsLoginAccountByEmail(user.email);
    expect(before.ok && before.account).toBeNull();
    expect(await authorize(user.email, 'team-set-pw-1')).toBeNull();

    // Stage the first password.
    const out = await setPassword(user.userId, 'team-set-pw-1');
    expect(out).toEqual({ ok: true, created: true, outstandingResetTokensExpired: 0 });

    // The row is a clean in-app bcrypt credential (no legacy provenance).
    const row = await loadCredentialRow(user.userId);
    expect(row).toMatchObject({
      hash_scheme: 'bcrypt',
      imported_from_legacy_at: null,
      failed_attempt_count: 0,
      locked_until: null,
    });

    // The real authorize core signs in with it (clean bcrypt path).
    const ok = await authorize(user.email, 'team-set-pw-1');
    expect(ok).toMatchObject({ id: String(user.userId), email: user.email });

    // Wrong password fails closed.
    expect(await authorize(user.email, 'wrong-pw-9')).toBeNull();
  });

  it('re-set ROTATES (created:false): old password fails, new password works', async () => {
    const user = await seedBareLoginUser(harness.conn, { role: 'admin' });

    const first = await setPassword(user.userId, 'team-set-pw-old');
    expect(first).toMatchObject({ ok: true, created: true });
    expect(await authorize(user.email, 'team-set-pw-old')).not.toBeNull();

    const second = await setPassword(user.userId, 'team-set-pw-new');
    expect(second).toMatchObject({ ok: true, created: false });

    expect(await authorize(user.email, 'team-set-pw-old')).toBeNull();
    expect(await authorize(user.email, 'team-set-pw-new')).toMatchObject({
      id: String(user.userId),
    });
  });
});

describe('admin set-password arc — token invalidation + fail-closed', () => {
  it('invalidates outstanding password-reset tokens on set', async () => {
    const user = await seedBareLoginUser(harness.conn, { role: 'builder' });
    const token = await insertSyntheticAccountSecurityToken(harness.conn, {
      userId: user.userId,
      kind: CREDENTIALS_PASSWORD_RESET_TOKEN_KIND,
      expiresInHours: 1, // outstanding (unredeemed, unexpired vs frozen NOW)
    });

    const out = await setPassword(user.userId, 'team-set-pw-tok');
    expect(out).toMatchObject({ ok: true, outstandingResetTokensExpired: 1 });

    // The token was soft-invalidated (expires_at pulled back to NOW).
    const row = await loadResetToken(token.tokenId);
    expect(row).not.toBeNull();
    expect(row!.redeemed_at).toBeNull();
    expect(row!.expires_at.getTime()).toBeLessThanOrEqual(NOW.getTime());
  });

  it('fails closed on a too-short password — NO credential row created', async () => {
    const user = await seedBareLoginUser(harness.conn, { role: 'operator' });

    const out = await setPassword(user.userId, 'short');
    expect(out).toMatchObject({ ok: false, kind: 'validation' });

    // No row was written; the user still cannot sign in.
    expect(await loadCredentialRow(user.userId)).toBeNull();
    expect(await authorize(user.email, 'short')).toBeNull();
  });
});
