/**
 * apps/web/app/auth/reset-password/actions.test.ts
 *
 * S256 Path PE-3 — resetCredentialsPasswordAction coverage. Cross-cutting
 * axes:
 *   - DORMANCY: flag off ⇒ refuses; NO redeem reachable.
 *   - Input validation runs BEFORE token work (a malformed submission
 *     never consumes the token): min 8 / max 256 / confirm-match.
 *   - UNIFORM FAILURE COPY: not_found, expired, already_redeemed, and
 *     wrong-kind all return the IDENTICAL message (no token-state
 *     probing). Wrong-kind = cross-enum REJECT (S113 placement).
 *   - Happy path: redeem → bcrypt upsert (lockout cleared by the upsert
 *     SET) → outstanding-token invalidation (excluding the redeemed id)
 *     → users.session_version_bumped_at stamp → security event + audit.
 *   - Best-effort semantics: expire/bump failures flag but do NOT fail
 *     the action (the password IS set); upsert failure DOES fail.
 *   - Per-IP rate limit on the confirm surface.
 *   - S88 hygiene: password / bcrypt hash / email never in payloads.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as SharedModule from '@client/shared';

const FIXED_BCRYPT_HASH = '$2b$10$abcdefghijklmnopqrstuvABCDEFGHIJKLMNOPQRSTUV123456789012';

const mocks = vi.hoisted(() => ({
  isCredentialsLoginEnabled: vi.fn(() => true),
  checkPerIpRateLimit: vi.fn(),
  redeemAccountSecurityTokenByHash: vi.fn(),
  upsertUserCredentialBcrypt: vi.fn(),
  expireOutstandingAccountSecurityTokensForUser: vi.fn(),
  usersUpdate: vi.fn(),
  hashPasswordBcrypt: vi.fn(),
  sendSecurityAlert: vi.fn(),
  auditLog: vi.fn(),
  headersGet: vi.fn(),
  loggerInfo: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
  sentryCaptureException: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => mocks.headersGet(n) }),
}));

vi.mock('@sentry/nextjs', () => ({
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
}));

vi.mock('@/lib/audit-log', () => ({
  auditLog: (...args: unknown[]) => mocks.auditLog(...args),
}));

vi.mock('@/lib/security-alerts', () => ({
  sendSecurityAlert: (...args: unknown[]) => mocks.sendSecurityAlert(...args),
}));

vi.mock('@/lib/rate-limit/per-ip', () => ({
  checkPerIpRateLimit: (opts: unknown) => mocks.checkPerIpRateLimit(opts),
}));

vi.mock('@/lib/credentials-auth/credentials-login-flag', () => ({
  isCredentialsLoginEnabled: () => mocks.isCredentialsLoginEnabled(),
}));

vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedModule>();
  return {
    ...actual,
    adminScopedQuery: <T>(_r: unknown, fn: () => Promise<T>) => fn(),
    hashPasswordBcrypt: (pw: string) => mocks.hashPasswordBcrypt(pw),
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
      set: () => ({ where: () => mocks.usersUpdate() }),
    }),
  },
  users: {
    id: Symbol.for('test:users.id'),
    sessionVersionBumpedAt: Symbol.for('test:users.sessionVersionBumpedAt'),
    updatedAt: Symbol.for('test:users.updatedAt'),
  },
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
  redeemAccountSecurityTokenByHash: (opts: unknown) => mocks.redeemAccountSecurityTokenByHash(opts),
  upsertUserCredentialBcrypt: (opts: unknown) => mocks.upsertUserCredentialBcrypt(opts),
  expireOutstandingAccountSecurityTokensForUser: (opts: unknown) =>
    mocks.expireOutstandingAccountSecurityTokensForUser(opts),
}));

import { resetCredentialsPasswordAction } from './actions';
import { RESET_PASSWORD_INVALID_LINK_MESSAGE } from './_lib/action-types';
import { hashCredentialsPasswordResetToken } from '@client/shared';

// Low-entropy test fixtures (gitleaks S132/S255 class — every keyword-
// adjacent all-[\w-] literal stays under Shannon entropy 3.5; the 'aaa'
// tails do that).
const TOKEN_PLAINTEXT = 'plaintext-token-test-reset-aaaaaaaaaaaaaaaa';
const HASH = hashCredentialsPasswordResetToken(TOKEN_PLAINTEXT);
const NEW_PASSWORD = 'new-pass-aaaa';

function makeFormData(opts: {
  token?: string | null;
  password?: string | null;
  passwordConfirm?: string | null;
}): FormData {
  const fd = new FormData();
  if (opts.token != null) fd.set('token', opts.token);
  if (opts.password != null) fd.set('password', opts.password);
  if (opts.passwordConfirm != null) fd.set('passwordConfirm', opts.passwordConfirm);
  return fd;
}

function actValid() {
  return resetCredentialsPasswordAction(
    undefined,
    makeFormData({ token: TOKEN_PLAINTEXT, password: NEW_PASSWORD, passwordConfirm: NEW_PASSWORD })
  );
}

function makeToken(kind = 'credentials_password_reset', userId = 42) {
  return {
    id: 77,
    tokenHash: HASH,
    userId,
    kind,
    requestSource: 'self_service' as const,
    requestedIp: '198.51.0.0/16',
    issuedAt: new Date('2026-06-12T17:30:00.000Z'),
    expiresAt: new Date('2026-06-12T18:30:00.000Z'),
    redeemedAt: new Date('2026-06-12T18:00:00.000Z'),
    redeemedIp: '198.51.0.0/16',
    createdAt: new Date('2026-06-12T17:30:00.000Z'),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isCredentialsLoginEnabled.mockReturnValue(true);
  mocks.headersGet.mockImplementation((name: string) =>
    name === 'x-forwarded-for' ? '198.51.100.42' : null
  );
  mocks.checkPerIpRateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
  mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
    kind: 'ok',
    previousRedeemedAt: null,
    token: makeToken(),
  });
  mocks.hashPasswordBcrypt.mockResolvedValue(FIXED_BCRYPT_HASH);
  mocks.upsertUserCredentialBcrypt.mockResolvedValue({ ok: true, created: false });
  mocks.expireOutstandingAccountSecurityTokensForUser.mockResolvedValue({
    ok: true,
    expiredCount: 1,
  });
  mocks.usersUpdate.mockResolvedValue([{ affectedRows: 1 }]);
  mocks.sendSecurityAlert.mockResolvedValue(undefined);
  mocks.auditLog.mockResolvedValue(undefined);
});

describe('dormancy (flag off)', () => {
  it('refuses + never reaches the redeem path', async () => {
    mocks.isCredentialsLoginEnabled.mockReturnValue(false);

    const result = await actValid();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('ResetPasswordUnavailableError');
    expect(mocks.redeemAccountSecurityTokenByHash).not.toHaveBeenCalled();
    expect(mocks.upsertUserCredentialBcrypt).not.toHaveBeenCalled();
  });
});

describe('input validation BEFORE token work', () => {
  it.each([
    ['missing token', { password: NEW_PASSWORD, passwordConfirm: NEW_PASSWORD }],
    ['short password', { token: TOKEN_PLAINTEXT, password: 'aaaa', passwordConfirm: 'aaaa' }],
    [
      'over-length password',
      {
        token: TOKEN_PLAINTEXT,
        password: 'a'.repeat(257),
        passwordConfirm: 'a'.repeat(257),
      },
    ],
    [
      'confirm mismatch',
      { token: TOKEN_PLAINTEXT, password: NEW_PASSWORD, passwordConfirm: 'other-pass-aaaa' },
    ],
  ] as const)('%s: fails WITHOUT consuming the token', async (_label, fields) => {
    const result = await resetCredentialsPasswordAction(undefined, makeFormData(fields));

    expect(result.ok).toBe(false);
    expect(mocks.redeemAccountSecurityTokenByHash).not.toHaveBeenCalled();
    expect(mocks.upsertUserCredentialBcrypt).not.toHaveBeenCalled();
  });

  it('short password surfaces the min-length validation copy', async () => {
    const result = await resetCredentialsPasswordAction(
      undefined,
      makeFormData({ token: TOKEN_PLAINTEXT, password: 'aaaa', passwordConfirm: 'aaaa' })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('ResetPasswordValidationError');
    expect(result.message).toContain('at least 8 characters');
  });
});

describe('per-IP rate limit (confirm surface)', () => {
  it('limited: typed error; redeem NOT reached', async () => {
    mocks.checkPerIpRateLimit.mockResolvedValue({
      ok: false,
      kind: 'limited',
      retryAfterSeconds: 600,
    });

    const result = await actValid();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('ResetPasswordRateLimitedError');
    expect(mocks.redeemAccountSecurityTokenByHash).not.toHaveBeenCalled();
    expect(mocks.checkPerIpRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ surface: 'credentials_password_reset_confirm' })
    );
  });
});

describe('uniform failure copy — token states', () => {
  it.each([
    ['not_found', { kind: 'not_found' }],
    ['expired', { kind: 'expired', token: makeToken() }],
    [
      'already_redeemed',
      {
        kind: 'already_redeemed',
        token: makeToken(),
        previousRedeemedAt: new Date('2026-06-12T17:45:00.000Z'),
      },
    ],
    [
      'wrong-kind (cross-enum REJECT)',
      { kind: 'ok', previousRedeemedAt: null, token: makeToken('self_service_force_reauth') },
    ],
  ] as const)('%s → the ONE invalid-link message; NO password write', async (_label, outcome) => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue(outcome);

    const result = await actValid();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('ResetPasswordInvalidLinkError');
    expect(result.message).toBe(RESET_PASSWORD_INVALID_LINK_MESSAGE);
    expect(mocks.upsertUserCredentialBcrypt).not.toHaveBeenCalled();
    expect(mocks.usersUpdate).not.toHaveBeenCalled();
  });

  it('wrong-kind flags a reason=wrong_kind security event (operator signal)', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'ok',
      previousRedeemedAt: null,
      token: makeToken('two_factor_disable'),
    });

    await actValid();

    expect(mocks.sendSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.credentials_password_reset_failure',
        payload: expect.objectContaining({ reason: 'wrong_kind' }),
      })
    );
  });
});

describe('happy path', () => {
  it('redeem → bcrypt upsert → outstanding invalidation (excluding redeemed id) → session bump → audit', async () => {
    const result = await actValid();

    expect(result).toEqual({ ok: true, kind: 'password_updated' });

    // Redeem keyed by the SHA-256 of the submitted plaintext.
    expect(mocks.redeemAccountSecurityTokenByHash).toHaveBeenCalledWith(
      expect.objectContaining({ hash: HASH })
    );

    // Password hashed once, persisted via the UPSERT (which also clears
    // the lockout — pinned in user-credentials.test.ts).
    expect(mocks.hashPasswordBcrypt).toHaveBeenCalledWith(NEW_PASSWORD);
    expect(mocks.upsertUserCredentialBcrypt).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 42, passwordHash: FIXED_BCRYPT_HASH })
    );

    // Outstanding sibling tokens die with the reset.
    expect(mocks.expireOutstandingAccountSecurityTokensForUser).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 42,
        kind: 'credentials_password_reset',
        excludeTokenId: 77,
      })
    );

    // S93 substrate: other sessions force-reauthed.
    expect(mocks.usersUpdate).toHaveBeenCalledTimes(1);

    expect(mocks.sendSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.credentials_password_reset_success',
        actorUserId: 42,
      })
    );
    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'auth.credentials_password_reset.completed',
        actorUserId: 42,
        payload: expect.objectContaining({
          userId: 42,
          accountSecurityTokenId: 77,
          credentialCreated: false,
          sessionBumped: true,
        }),
      })
    );
  });

  it('reports credentialCreated=true for a never-imported user minting their first row', async () => {
    mocks.upsertUserCredentialBcrypt.mockResolvedValue({ ok: true, created: true });

    await actValid();

    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ credentialCreated: true }),
      })
    );
  });
});

describe('failure semantics after redeem', () => {
  it('upsert failure FAILS the action (typed persist error); no invalidation, no bump', async () => {
    mocks.upsertUserCredentialBcrypt.mockResolvedValue({
      ok: false,
      kind: 'persist_failed',
      error: new Error('db down'),
    });

    const result = await actValid();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('ResetPasswordPersistFailedError');
    expect(mocks.expireOutstandingAccountSecurityTokensForUser).not.toHaveBeenCalled();
    expect(mocks.usersUpdate).not.toHaveBeenCalled();
    expect(mocks.sendSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.credentials_password_reset_persist_failed',
        severity: 'medium',
      })
    );
  });

  it('outstanding-invalidation failure is best-effort: action still succeeds + flags', async () => {
    mocks.expireOutstandingAccountSecurityTokensForUser.mockResolvedValue({
      ok: false,
      kind: 'persist_failed',
      error: new Error('db down'),
    });

    const result = await actValid();

    expect(result).toEqual({ ok: true, kind: 'password_updated' });
    expect(mocks.sendSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.credentials_password_reset_bookkeeping_failed',
        payload: expect.objectContaining({ step: 'expire_outstanding_tokens' }),
      })
    );
  });

  it('session-bump failure is best-effort: action still succeeds + flags + audit says sessionBumped=false', async () => {
    mocks.usersUpdate.mockRejectedValue(new Error('db down'));

    const result = await actValid();

    expect(result).toEqual({ ok: true, kind: 'password_updated' });
    expect(mocks.sendSecurityAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.credentials_password_reset_bookkeeping_failed',
        payload: expect.objectContaining({ step: 'session_version_bump' }),
      })
    );
    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ sessionBumped: false }),
      })
    );
  });
});

describe('S88 payload hygiene', () => {
  it('password, bcrypt hash, and token plaintext never enter payloads / logs', async () => {
    await actValid();

    const dumps = [
      ...mocks.auditLog.mock.calls.map((c) => JSON.stringify(c[0])),
      ...mocks.sendSecurityAlert.mock.calls.map((c) => JSON.stringify(c[0])),
      ...mocks.loggerInfo.mock.calls.map((c) => JSON.stringify(c)),
      ...mocks.sentryAddBreadcrumb.mock.calls.map((c) => JSON.stringify(c)),
    ];
    expect(dumps.length).toBeGreaterThan(0);
    for (const dump of dumps) {
      expect(dump).not.toContain(NEW_PASSWORD);
      expect(dump).not.toContain(FIXED_BCRYPT_HASH);
      expect(dump).not.toContain(TOKEN_PLAINTEXT);
    }
  });
});
