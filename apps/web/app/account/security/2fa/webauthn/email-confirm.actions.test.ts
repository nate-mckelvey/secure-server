/**
 * apps/web/app/account/security/2fa/webauthn/email-confirm.actions.test.ts
 *
 * S103 retrofit — tests for requestDisableWebauthnCredentialAction +
 * confirmDisableWebauthnCredentialAction (the S95 GET-confirm + POST-redeem
 * email-confirm path). Closes carry-OUT-S102-secondary.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import type * as SharedModule from '@client/shared';

const mocks = vi.hoisted(() => ({
  requireSignedInUser: vi.fn(),
  auditLog: vi.fn(),
  headers: vi.fn(),
  cookieJarSet: vi.fn(),
  cookies: vi.fn(),
  auth: vi.fn(),
  unstable_update: vi.fn(),
  enrollRate: vi.fn(),
  signinRate: vi.fn(),
  fetch: vi.fn(),
  sendDisableEmail: vi.fn(),
  findByCredentialId: vi.fn(),
  countActive: vi.fn(),
  insertAccountSecurityToken: vi.fn(),
  redeemAccountSecurityTokenByHash: vi.fn(),
  softDelete: vi.fn(),
  loadTotp: vi.fn(),
  deleteAllTrustedDevices: vi.fn(),
  dbUpdate: vi.fn(),
  insertWebauthn: vi.fn(),
  bumpCounter: vi.fn(),
  listActive: vi.fn(),
  deleteAllWebauthn: vi.fn(),
  generateRegistrationOptionsForUser: vi.fn(),
  verifyRegistrationResponseFromUser: vi.fn(),
  generateAuthenticationOptionsForUser: vi.fn(),
  verifyAuthenticationResponseFromUser: vi.fn(),
}));

vi.mock('@/lib/auth-helpers', () => ({
  requireSignedInUser: (...args: unknown[]) => mocks.requireSignedInUser(...args),
  currentVerifiedUserId: async () => 42,
}));
vi.mock('@/lib/audit-log', () => ({
  auditLog: (...args: unknown[]) => mocks.auditLog(...args),
}));
vi.mock('@/lib/rate-limit/webauthn-rate-limit', () => ({
  checkWebauthnEnrollVerifyRateLimit: (...args: unknown[]) => mocks.enrollRate(...args),
  checkWebauthnSignInVerifyRateLimit: (...args: unknown[]) => mocks.signinRate(...args),
}));
vi.mock('@/lib/trusted-device-mint', () => ({
  mintTrustedDeviceForUser: vi.fn(),
}));
vi.mock('next/headers', () => ({
  headers: () => mocks.headers(),
  cookies: () => mocks.cookies(),
}));
vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));
vi.mock('@/auth', () => ({
  auth: () => mocks.auth(),
  unstable_update: (...args: unknown[]) => mocks.unstable_update(...args),
}));
vi.mock('./_lib/send-webauthn-disable-confirm-email', () => ({
  sendWebauthnDisableConfirmEmail: (...args: unknown[]) => mocks.sendDisableEmail(...args),
}));
vi.mock('@client/shared', async () => {
  const actual = await vi.importActual<typeof SharedModule>('@client/shared');
  return {
    ...actual,
    generateRegistrationOptionsForUser: (...args: unknown[]) =>
      mocks.generateRegistrationOptionsForUser(...args),
    verifyRegistrationResponseFromUser: (...args: unknown[]) =>
      mocks.verifyRegistrationResponseFromUser(...args),
    generateAuthenticationOptionsForUser: (...args: unknown[]) =>
      mocks.generateAuthenticationOptionsForUser(...args),
    verifyAuthenticationResponseFromUser: (...args: unknown[]) =>
      mocks.verifyAuthenticationResponseFromUser(...args),
  };
});
vi.mock('@client/db', () => ({
  findWebauthnCredentialByCredentialId: (...args: unknown[]) => mocks.findByCredentialId(...args),
  countActiveWebauthnCredentialsByUserId: (...args: unknown[]) => mocks.countActive(...args),
  insertAccountSecurityToken: (...args: unknown[]) => mocks.insertAccountSecurityToken(...args),
  redeemAccountSecurityTokenByHash: (...args: unknown[]) =>
    mocks.redeemAccountSecurityTokenByHash(...args),
  softDeleteWebauthnCredentialById: (...args: unknown[]) => mocks.softDelete(...args),
  loadActiveUser2faSecretByUserId: (...args: unknown[]) => mocks.loadTotp(...args),
  deleteAllTrustedDevicesByUserId: (...args: unknown[]) => mocks.deleteAllTrustedDevices(...args),
  deleteAllWebauthnCredentialsByUserId: (...args: unknown[]) => mocks.deleteAllWebauthn(...args),
  insertWebauthnCredential: (...args: unknown[]) => mocks.insertWebauthn(...args),
  bumpWebauthnCredentialCounter: (...args: unknown[]) => mocks.bumpCounter(...args),
  listActiveWebauthnCredentialsByUserId: (...args: unknown[]) => mocks.listActive(...args),
  db: {
    update: () => ({ set: () => ({ where: () => mocks.dbUpdate() }) }),
    select: () => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }) }),
  },
  eq: () => ({}),
  users: { id: Symbol.for('users.id') },
}));

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TURNSTILE_SECRET_KEY = 'test-turnstile-secret';
  globalThis.fetch = mocks.fetch as unknown as typeof fetch;
  mocks.fetch.mockResolvedValue({ json: async () => ({ success: true }) } as unknown);
  mocks.cookies.mockResolvedValue({
    set: mocks.cookieJarSet,
    get: () => undefined,
    delete: () => undefined,
  });
  mocks.headers.mockResolvedValue({
    get: (h: string) => (h === 'x-forwarded-for' ? '203.0.113.7' : null),
  });
  mocks.requireSignedInUser.mockResolvedValue({ id: 42, email: 'u@example.com', name: 'U' });
  mocks.enrollRate.mockResolvedValue({ ok: true, kind: 'allowed', count: 1, remaining: 4 });
  mocks.signinRate.mockResolvedValue({ ok: true, kind: 'allowed', count: 1, remaining: 4 });
  mocks.auditLog.mockResolvedValue(undefined);
  mocks.sendDisableEmail.mockResolvedValue({ ok: true, providerMessageId: 'msg-1' });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const ACTIVE_CRED = {
  id: 1,
  userId: 42,
  credentialId: 'cred-abc',
  deviceName: 'YubiKey 5C',
  publicKey: Buffer.from([1]),
  counter: 5,
  disabledAt: null,
};

describe('requestDisableWebauthnCredentialAction (S103 retrofit)', () => {
  it('happy path: per-credential token kind when other credentials remain', async () => {
    mocks.findByCredentialId.mockResolvedValue({ kind: 'ok', credential: ACTIVE_CRED });
    mocks.countActive.mockResolvedValue(3); // remainingAfterRemoval=2
    mocks.loadTotp.mockResolvedValue({ status: 'inactive' });
    mocks.insertAccountSecurityToken.mockResolvedValue({ ok: true, id: 77 });

    const { requestDisableWebauthnCredentialAction } = await import('./actions');
    const fd = new FormData();
    fd.set('credentialId', 'cred-abc');
    fd.set('cf-turnstile-response', 'tok');
    const result = await requestDisableWebauthnCredentialAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.tokenKind).toBe('webauthn_disable_credential');
    expect(mocks.insertAccountSecurityToken).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'webauthn_disable_credential' })
    );
  });

  it('happy path: full-disable token kind when last credential AND no TOTP', async () => {
    mocks.findByCredentialId.mockResolvedValue({ kind: 'ok', credential: ACTIVE_CRED });
    mocks.countActive.mockResolvedValue(1); // remainingAfterRemoval=0
    mocks.loadTotp.mockResolvedValue({ status: 'inactive' });
    mocks.insertAccountSecurityToken.mockResolvedValue({ ok: true, id: 78 });

    const { requestDisableWebauthnCredentialAction } = await import('./actions');
    const fd = new FormData();
    fd.set('credentialId', 'cred-abc');
    fd.set('cf-turnstile-response', 'tok');
    const result = await requestDisableWebauthnCredentialAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.tokenKind).toBe('webauthn_disable_full');
  });

  it('per-credential token when last credential BUT TOTP enrolled', async () => {
    mocks.findByCredentialId.mockResolvedValue({ kind: 'ok', credential: ACTIVE_CRED });
    mocks.countActive.mockResolvedValue(1);
    mocks.loadTotp.mockResolvedValue({ status: 'active', secret: { id: 1 } });
    mocks.insertAccountSecurityToken.mockResolvedValue({ ok: true, id: 79 });

    const { requestDisableWebauthnCredentialAction } = await import('./actions');
    const fd = new FormData();
    fd.set('credentialId', 'cred-abc');
    fd.set('cf-turnstile-response', 'tok');
    const result = await requestDisableWebauthnCredentialAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.tokenKind).toBe('webauthn_disable_credential');
  });

  it('not_found when credential belongs to a different user', async () => {
    mocks.findByCredentialId.mockResolvedValue({
      kind: 'ok',
      credential: { ...ACTIVE_CRED, userId: 99 },
    });

    const { requestDisableWebauthnCredentialAction } = await import('./actions');
    const fd = new FormData();
    fd.set('credentialId', 'cred-abc');
    fd.set('cf-turnstile-response', 'tok');
    const result = await requestDisableWebauthnCredentialAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('WebauthnCredentialNotFoundError');
  });

  it('missing Turnstile token → typed error', async () => {
    const { requestDisableWebauthnCredentialAction } = await import('./actions');
    const fd = new FormData();
    fd.set('credentialId', 'cred-abc');
    const result = await requestDisableWebauthnCredentialAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('WebauthnTurnstileMissingTokenError');
  });
});

describe('confirmDisableWebauthnCredentialAction (S103 retrofit)', () => {
  it('happy path: redeems + soft-deletes credential + audits', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'redeemed',
      token: {
        id: 88,
        userId: 42,
        kind: 'webauthn_disable_credential',
        expiresAt: new Date(),
      },
    });
    mocks.findByCredentialId.mockResolvedValue({ kind: 'ok', credential: ACTIVE_CRED });
    mocks.softDelete.mockResolvedValue({ ok: true, disabledRows: 1 });
    mocks.countActive.mockResolvedValue(2);

    const { confirmDisableWebauthnCredentialAction } = await import('./actions');
    const fd = new FormData();
    fd.set('token', 'plaintext');
    fd.set('credentialId', 'cred-abc');
    const result = await confirmDisableWebauthnCredentialAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('webauthn_credential_disabled');
    expect(mocks.softDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 1, userId: 42 }));
  });

  it('full-disable: webauthn_disable_full kind + remainingCount=0 + no TOTP triggers cascade', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'redeemed',
      token: {
        id: 89,
        userId: 42,
        kind: 'webauthn_disable_full',
        expiresAt: new Date(),
      },
    });
    mocks.findByCredentialId.mockResolvedValue({ kind: 'ok', credential: ACTIVE_CRED });
    mocks.softDelete.mockResolvedValue({ ok: true, disabledRows: 1 });
    mocks.countActive.mockResolvedValue(0);
    mocks.loadTotp.mockResolvedValue({ status: 'inactive' });
    mocks.deleteAllTrustedDevices.mockResolvedValue({ ok: true, deletedRows: 2 });
    mocks.dbUpdate.mockResolvedValue([{ affectedRows: 1 }]);
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.unstable_update.mockResolvedValue(undefined);

    const { confirmDisableWebauthnCredentialAction } = await import('./actions');
    const fd = new FormData();
    fd.set('token', 'plaintext');
    fd.set('credentialId', 'cred-abc');
    const result = await confirmDisableWebauthnCredentialAction(undefined, fd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('webauthn_full_disable_confirmed');
    expect(mocks.deleteAllTrustedDevices).toHaveBeenCalledWith(42);
    expect(mocks.unstable_update).toHaveBeenCalled();
  });

  it('idempotent: already_redeemed → webauthn_disable_already_confirmed', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'already_redeemed',
      token: { id: 88, userId: 42, kind: 'webauthn_disable_credential', expiresAt: new Date() },
    });

    const { confirmDisableWebauthnCredentialAction } = await import('./actions');
    const fd = new FormData();
    fd.set('token', 'plaintext');
    fd.set('credentialId', 'cred-abc');
    const result = await confirmDisableWebauthnCredentialAction(undefined, fd);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('webauthn_disable_already_confirmed');
  });

  it('expired token → typed expired error', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'expired',
      token: { id: 88, userId: 42, kind: 'webauthn_disable_credential', expiresAt: new Date() },
    });
    const { confirmDisableWebauthnCredentialAction } = await import('./actions');
    const fd = new FormData();
    fd.set('token', 'plaintext');
    fd.set('credentialId', 'cred-abc');
    const result = await confirmDisableWebauthnCredentialAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('WebauthnDisableConfirmTokenExpiredError');
  });

  it('mismatched token kind → typed not-found', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'redeemed',
      token: { id: 88, userId: 42, kind: 'two_factor_disable', expiresAt: new Date() },
    });
    const { confirmDisableWebauthnCredentialAction } = await import('./actions');
    const fd = new FormData();
    fd.set('token', 'plaintext');
    fd.set('credentialId', 'cred-abc');
    const result = await confirmDisableWebauthnCredentialAction(undefined, fd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('WebauthnDisableConfirmTokenNotFoundError');
  });
});
