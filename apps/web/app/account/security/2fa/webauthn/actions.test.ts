/**
 * apps/web/app/account/security/2fa/webauthn/actions.test.ts
 *
 * S102 — Server Action tests focused on the critical branches: cap
 * enforcement, challenge cookie binding, counter-rollback rejection
 * (LOAD-BEARING security), and the happy paths. Mocks DB + @client/shared
 * + auth + Turnstile + rate-limit + headers/cookies.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireSignedInUser: vi.fn(),
  auth: vi.fn(),
  unstable_update: vi.fn(),
  listActiveWebauthnCredentialsByUserId: vi.fn(),
  countActiveWebauthnCredentialsByUserId: vi.fn(),
  findWebauthnCredentialByCredentialId: vi.fn(),
  insertWebauthnCredential: vi.fn(),
  bumpWebauthnCredentialCounter: vi.fn(),
  generateRegistrationOptionsForUser: vi.fn(),
  verifyRegistrationResponseFromUser: vi.fn(),
  generateAuthenticationOptionsForUser: vi.fn(),
  verifyAuthenticationResponseFromUser: vi.fn(),
  checkWebauthnEnrollVerifyRateLimit: vi.fn(),
  checkWebauthnSignInVerifyRateLimit: vi.fn(),
  auditLog: vi.fn(),
  dbUpdate: vi.fn(),
  fetch: vi.fn(),
  cookies: {
    set: vi.fn(),
    get: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock('next/headers', () => ({
  headers: () =>
    Promise.resolve({
      get: (_: string) => '203.0.113.1',
    }),
  cookies: () => Promise.resolve(mocks.cookies),
}));

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

vi.mock('@/auth', () => ({
  auth: () => mocks.auth(),
  unstable_update: (opts: unknown) => mocks.unstable_update(opts),
}));

vi.mock('@/lib/audit-log', () => ({
  auditLog: (opts: unknown) => mocks.auditLog(opts),
}));

// The session-id parts of the real helpers, over the mocked session; their
// user-row checks are covered in lib/auth-helpers.test.ts.
async function mockedSessionUserId(): Promise<number | null> {
  const session = (await mocks.auth()) as { user?: { id?: unknown } } | null;
  const id = Number(session?.user?.id);
  return Number.isFinite(id) && id > 0 ? id : null;
}

vi.mock('@/lib/auth-helpers', () => ({
  requireSignedInUser: (path: string) => mocks.requireSignedInUser(path),
  currentVerifiedUserId: async () => 42,
  pendingSignInUserId: () => mockedSessionUserId(),
}));

vi.mock('@/lib/rate-limit/webauthn-rate-limit', () => ({
  checkWebauthnEnrollVerifyRateLimit: (opts: unknown) =>
    mocks.checkWebauthnEnrollVerifyRateLimit(opts),
  checkWebauthnSignInVerifyRateLimit: (opts: unknown) =>
    mocks.checkWebauthnSignInVerifyRateLimit(opts),
}));

vi.mock('@client/shared', () => ({
  MAX_ACTIVE_WEBAUTHN_CREDENTIALS_PER_USER: 5,
  WEBAUTHN_AUDIT_ACTIONS: {
    enrolled: 'user.two_factor_webauthn.enrolled',
    enroll_failed: 'user.two_factor_webauthn.enroll_failed',
    verified: 'user.two_factor_webauthn.verified',
    verify_failed: 'user.two_factor_webauthn.verify_failed',
    counter_rollback_detected: 'user.two_factor_webauthn.counter_rollback_detected',
    disabled: 'user.two_factor_webauthn.disabled',
    disable_requested: 'user.two_factor_webauthn.disable_requested',
  },
  generateRegistrationOptionsForUser: (input: unknown) =>
    mocks.generateRegistrationOptionsForUser(input),
  verifyRegistrationResponseFromUser: (input: unknown) =>
    mocks.verifyRegistrationResponseFromUser(input),
  generateAuthenticationOptionsForUser: (input: unknown) =>
    mocks.generateAuthenticationOptionsForUser(input),
  verifyAuthenticationResponseFromUser: (input: unknown) =>
    mocks.verifyAuthenticationResponseFromUser(input),
  logger: { info: vi.fn(), warn: vi.fn() },
  truncateClientIp: (raw: string | null) =>
    raw ? raw.split('.').slice(0, 2).join('.') + '.0.0' : null,
}));

vi.mock('@client/db', () => ({
  bumpWebauthnCredentialCounter: (opts: unknown) => mocks.bumpWebauthnCredentialCounter(opts),
  countActiveWebauthnCredentialsByUserId: (id: number) =>
    mocks.countActiveWebauthnCredentialsByUserId(id),
  findWebauthnCredentialByCredentialId: (id: string) =>
    mocks.findWebauthnCredentialByCredentialId(id),
  insertWebauthnCredential: (opts: unknown) => mocks.insertWebauthnCredential(opts),
  listActiveWebauthnCredentialsByUserId: (id: number) =>
    mocks.listActiveWebauthnCredentialsByUserId(id),
  db: {
    update: () => ({
      set: () => ({
        where: () => mocks.dbUpdate(),
      }),
    }),
  },
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
  users: Symbol.for('test:users'),
}));

// Stub Turnstile fetch to succeed.
beforeEach(() => {
  vi.clearAllMocks();
  process.env.TURNSTILE_SECRET_KEY = 'test-secret';
  vi.stubGlobal(
    'fetch',
    async () => new Response(JSON.stringify({ success: true, action: '' }), { status: 200 })
  );
});

import {
  generateWebauthnAuthenticationOptionsAction,
  generateWebauthnRegistrationOptionsAction,
  verifyWebauthnAtSignInAction,
  verifyWebauthnRegistrationAction,
} from './actions';

const USER = { id: 42, email: 'alice@example.com', name: 'Alice', role: 'user' };

function fd(entries: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.set(k, v);
  return f;
}

describe('generateWebauthnRegistrationOptionsAction', () => {
  it('rejects when Turnstile token is missing', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    const result = await generateWebauthnRegistrationOptionsAction(undefined, fd({}));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('WebauthnTurnstileMissingTokenError');
  });

  it('rejects when the user is at the per-user cap', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.listActiveWebauthnCredentialsByUserId.mockResolvedValue(
      Array.from({ length: 5 }, (_, i) => ({
        credentialId: `cred-${i}`,
        transports: null,
      }))
    );
    const result = await generateWebauthnRegistrationOptionsAction(
      undefined,
      fd({ 'cf-turnstile-response': 'tok' })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('WebauthnMaxCredentialsReachedError');
  });

  it('happy path: returns options + sets challenge cookie', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.listActiveWebauthnCredentialsByUserId.mockResolvedValue([]);
    mocks.generateRegistrationOptionsForUser.mockResolvedValue({
      challenge: 'CHALLENGE-XYZ',
      rp: { id: 'portal.example.com', name: 'Client Portal' },
      user: { id: 'dXNlcg', name: 'alice@example.com' },
    });
    const result = await generateWebauthnRegistrationOptionsAction(
      undefined,
      fd({ 'cf-turnstile-response': 'tok' })
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((result.optionsJSON as { challenge: string }).challenge).toBe('CHALLENGE-XYZ');
    expect(mocks.cookies.set).toHaveBeenCalledWith(
      '__webauthn_enroll_challenge',
      'CHALLENGE-XYZ',
      expect.objectContaining({ httpOnly: true, secure: true, sameSite: 'strict' })
    );
  });
});

describe('verifyWebauthnRegistrationAction', () => {
  it('rejects when challenge cookie is missing', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.checkWebauthnEnrollVerifyRateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
    mocks.countActiveWebauthnCredentialsByUserId.mockResolvedValue(0);
    mocks.cookies.get.mockReturnValue(undefined);

    const result = await verifyWebauthnRegistrationAction(
      undefined,
      fd({
        'cf-turnstile-response': 'tok',
        attestation_response: JSON.stringify({ id: 'x' }),
        device_name: 'YubiKey',
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('WebauthnEnrollChallengeMissingError');
  });

  it('rejects when verifyRegistrationResponseFromUser returns ok:false', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.checkWebauthnEnrollVerifyRateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
    mocks.countActiveWebauthnCredentialsByUserId.mockResolvedValue(0);
    mocks.cookies.get.mockReturnValue({ value: 'CH' });
    mocks.verifyRegistrationResponseFromUser.mockResolvedValue({
      ok: false,
      reason: 'bad signature',
    });

    const result = await verifyWebauthnRegistrationAction(
      undefined,
      fd({
        'cf-turnstile-response': 'tok',
        attestation_response: JSON.stringify({ id: 'x' }),
        device_name: 'YubiKey',
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('WebauthnEnrollVerifyFailedError');
  });

  it('happy path: INSERTs credential + clears cookie + writes audit row', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.checkWebauthnEnrollVerifyRateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
    mocks.countActiveWebauthnCredentialsByUserId.mockResolvedValue(0);
    mocks.cookies.get.mockReturnValue({ value: 'CH' });
    mocks.verifyRegistrationResponseFromUser.mockResolvedValue({
      ok: true,
      credentialId: 'cred-new',
      publicKey: new Uint8Array([1, 2, 3]),
      counter: 0,
      transports: ['usb'],
      aaguid: 'aaguid-X',
    });
    mocks.insertWebauthnCredential.mockResolvedValue({ ok: true, id: 101 });
    mocks.dbUpdate.mockResolvedValue([{ affectedRows: 1 }]);
    mocks.auditLog.mockResolvedValue(undefined);

    const result = await verifyWebauthnRegistrationAction(
      undefined,
      fd({
        'cf-turnstile-response': 'tok',
        attestation_response: JSON.stringify({ id: 'cred-new' }),
        device_name: 'YubiKey 5C',
      })
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.credentialId).toBe('cred-new');
    expect(result.deviceName).toBe('YubiKey 5C');
    expect(mocks.cookies.delete).toHaveBeenCalledWith('__webauthn_enroll_challenge');
    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'user.two_factor_webauthn.enrolled' })
    );
  });

  it('cap-race defense: rejects when count check at INSERT time hits cap', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.checkWebauthnEnrollVerifyRateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
    // The count at INSERT time has reached the cap (e.g. a concurrent
    // enrollment from another browser slipped past).
    mocks.countActiveWebauthnCredentialsByUserId.mockResolvedValue(5);
    mocks.cookies.get.mockReturnValue({ value: 'CH' });

    const result = await verifyWebauthnRegistrationAction(
      undefined,
      fd({
        'cf-turnstile-response': 'tok',
        attestation_response: JSON.stringify({ id: 'cred-new' }),
        device_name: 'X',
      })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('WebauthnMaxCredentialsReachedError');
  });
});

describe('generateWebauthnAuthenticationOptionsAction', () => {
  it('rejects when not signed in', async () => {
    mocks.auth.mockResolvedValue({ user: {} });
    const result = await generateWebauthnAuthenticationOptionsAction(undefined, fd({}));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('WebauthnNotSignedInError');
  });

  it('rejects when user has no enrolled credentials', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.listActiveWebauthnCredentialsByUserId.mockResolvedValue([]);
    const result = await generateWebauthnAuthenticationOptionsAction(undefined, fd({}));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('WebauthnSignInNotEnrolledError');
  });

  it('happy path: returns options + sets challenge cookie', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.listActiveWebauthnCredentialsByUserId.mockResolvedValue([
      { credentialId: 'c1', transports: ['usb'] },
    ]);
    mocks.generateAuthenticationOptionsForUser.mockResolvedValue({
      challenge: 'AUTH-CHALLENGE',
      rpId: 'portal.example.com',
    });
    const result = await generateWebauthnAuthenticationOptionsAction(undefined, fd({}));
    expect(result.ok).toBe(true);
    expect(mocks.cookies.set).toHaveBeenCalledWith(
      '__webauthn_signin_challenge',
      'AUTH-CHALLENGE',
      expect.objectContaining({ httpOnly: true })
    );
  });
});

describe('verifyWebauthnAtSignInAction', () => {
  it('rejects when credential is not found', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.checkWebauthnSignInVerifyRateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
    mocks.cookies.get.mockReturnValue({ value: 'CH' });
    mocks.findWebauthnCredentialByCredentialId.mockResolvedValue({ kind: 'not_found' });

    const result = await verifyWebauthnAtSignInAction(
      undefined,
      fd({ authentication_response: JSON.stringify({ id: 'unknown' }) })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('WebauthnCredentialNotFoundError');
  });

  it('rejects when credential is disabled', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.checkWebauthnSignInVerifyRateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
    mocks.cookies.get.mockReturnValue({ value: 'CH' });
    mocks.findWebauthnCredentialByCredentialId.mockResolvedValue({
      kind: 'disabled',
      credential: { id: 1, userId: 42, credentialId: 'c1' },
    });

    const result = await verifyWebauthnAtSignInAction(
      undefined,
      fd({ authentication_response: JSON.stringify({ id: 'c1' }) })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('WebauthnCredentialDisabledError');
  });

  it('LOAD-BEARING SECURITY: rejects + audit-rows on counter rollback (cloned authenticator signal)', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.checkWebauthnSignInVerifyRateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
    mocks.cookies.get.mockReturnValue({ value: 'CH' });
    mocks.findWebauthnCredentialByCredentialId.mockResolvedValue({
      kind: 'ok',
      credential: {
        id: 1,
        userId: 42,
        credentialId: 'c1',
        publicKey: Buffer.from([1, 2, 3]),
        counter: 10,
        transports: ['usb'],
      },
    });
    mocks.verifyAuthenticationResponseFromUser.mockResolvedValue({
      ok: true,
      newCounter: 5, // ROLLBACK — below stored 10
      userVerified: true,
    });
    mocks.bumpWebauthnCredentialCounter.mockResolvedValue({
      ok: false,
      kind: 'rollback_or_disabled',
    });

    const result = await verifyWebauthnAtSignInAction(
      undefined,
      fd({ authentication_response: JSON.stringify({ id: 'c1' }) })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('WebauthnCounterRollbackDetectedError');
    // Audit row was written with the counter_rollback_detected action.
    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'user.two_factor_webauthn.counter_rollback_detected',
      })
    );
  });

  it('happy path: verifies + bumps counter + clears flag + clears cookie + writes audit row', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.checkWebauthnSignInVerifyRateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
    mocks.cookies.get.mockReturnValue({ value: 'CH' });
    mocks.findWebauthnCredentialByCredentialId.mockResolvedValue({
      kind: 'ok',
      credential: {
        id: 1,
        userId: 42,
        credentialId: 'c1',
        publicKey: Buffer.from([1, 2, 3]),
        counter: 10,
        transports: ['usb'],
      },
    });
    mocks.verifyAuthenticationResponseFromUser.mockResolvedValue({
      ok: true,
      newCounter: 11,
      userVerified: true,
    });
    mocks.bumpWebauthnCredentialCounter.mockResolvedValue({ ok: true, affectedRows: 1 });
    mocks.dbUpdate.mockResolvedValue([{ affectedRows: 1 }]);
    mocks.unstable_update.mockResolvedValue(undefined);
    mocks.auditLog.mockResolvedValue(undefined);

    const result = await verifyWebauthnAtSignInAction(
      undefined,
      fd({ authentication_response: JSON.stringify({ id: 'c1' }) })
    );
    expect(result.ok).toBe(true);
    // The flag is only cleared with a server-minted proof (lib/two-factor-clear-proof.ts).
    expect(mocks.unstable_update).toHaveBeenCalledWith({
      user: { requires2faVerification: false },
      sessionUpdateProof: expect.stringMatching(/^42\./),
    });
    expect(mocks.cookies.delete).toHaveBeenCalledWith('__webauthn_signin_challenge');
    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'user.two_factor_webauthn.verified' })
    );
  });
});
