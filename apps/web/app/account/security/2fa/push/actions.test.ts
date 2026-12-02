/**
 * apps/web/app/account/security/2fa/push/actions.test.ts
 *
 * S107 — Server Action tests for the test-push-at-enrollment surfaces:
 *   - generatePushTestChallengeAction  (mints challenge + sends push)
 *   - verifyPushTestAtEnrollmentAction (verifies tappedNumber + marks confirmed)
 *   - checkPushTestStatusAction        (polls confirmation status)
 *
 * Mocks DB + @client/shared + auth + rate-limit + headers/cookies. The S105
 * sign-in surfaces are out-of-scope here (their behavior is unchanged at
 * S107); the cross-enum REJECT regime is covered by _lib/cross-enum-reject.test.ts.
 *
 * Test-push specific footguns covered:
 *   - PUSH-CHALLENGE-COOKIE-PATH-SCOPE — verify code never reads the sign-in
 *     cookie name; only PUSH_TEST_CHALLENGE_COOKIE_NAME.
 *   - TEST-PUSH-RATE-LIMIT-SHARED-NAMESPACE — verify path delegates to
 *     checkPushEnrollVerifyRateLimit (not a separate test-verify delegate).
 *   - cross-user / disabled-row collapse — confirms the helper's
 *     not_found_or_cross_user_or_disabled outcome maps to PushSubscription-
 *     NotFoundError at the action boundary.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireSignedInUser: vi.fn(),
  currentVerifiedUserId: vi.fn(),
  auth: vi.fn(),
  unstable_update: vi.fn(),
  findPushSubscriptionById: vi.fn(),
  markPushSubscriptionConfirmed: vi.fn(),
  softDeletePushSubscriptionByEndpoint: vi.fn(),
  checkPushEnrollVerifyRateLimit: vi.fn(),
  checkPushSignInVerifyRateLimit: vi.fn(),
  sendPushToSubscription: vi.fn(),
  signPushChallengeCookie: vi.fn(),
  verifyPushChallengeCookie: vi.fn(),
  auditLog: vi.fn(),
  cookies: {
    set: vi.fn(),
    get: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock('next/headers', () => ({
  headers: () =>
    Promise.resolve({
      get: (name: string) => (name === 'x-forwarded-for' ? '203.0.113.1' : null),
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
  pendingSignInUserId: () => mockedSessionUserId(),
  currentVerifiedUserId: () => mocks.currentVerifiedUserId(),
}));

vi.mock('@/lib/rate-limit/push-rate-limit', () => ({
  checkPushEnrollVerifyRateLimit: (opts: unknown) => mocks.checkPushEnrollVerifyRateLimit(opts),
  checkPushSignInVerifyRateLimit: (opts: unknown) => mocks.checkPushSignInVerifyRateLimit(opts),
}));

vi.mock('@/lib/push-challenge-cookie', () => ({
  PUSH_CHALLENGE_COOKIE_NAME: '__push_signin_challenge',
  PUSH_CHALLENGE_COOKIE_PATH: '/api/auth/push-verify',
  PUSH_CHALLENGE_TTL_SECONDS: 300,
  PUSH_TEST_CHALLENGE_COOKIE_NAME: '__push_test_challenge',
  PUSH_TEST_CHALLENGE_COOKIE_PATH: '/api/auth/push-test-verify',
  PUSH_TEST_CHALLENGE_TTL_SECONDS: 300,
  signPushChallengeCookie: (opts: unknown) => mocks.signPushChallengeCookie(opts),
  verifyPushChallengeCookie: (value: string) => mocks.verifyPushChallengeCookie(value),
}));

vi.mock('@client/shared', () => ({
  MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER: 5,
  PUSH_AUDIT_ACTIONS: {
    enroll_requested: 'user.two_factor_push.enroll_requested',
    enrolled: 'user.two_factor_push.enrolled',
    enroll_failed: 'user.two_factor_push.enroll_failed',
    enrollment_test_challenge_sent: 'user.two_factor_push.enrollment_test_challenge_sent',
    enrollment_test_confirmed: 'user.two_factor_push.enrollment_test_confirmed',
    enrollment_test_mismatch: 'user.two_factor_push.enrollment_test_mismatch',
    signin_challenge_sent: 'user.two_factor_push.signin_challenge_sent',
    signin_verified: 'user.two_factor_push.signin_verified',
    signin_verify_mismatch: 'user.two_factor_push.signin_verify_mismatch',
    signin_verify_failed: 'user.two_factor_push.signin_verify_failed',
    disable_requested: 'user.two_factor_push.disable_requested',
    disabled: 'user.two_factor_push.disabled',
    subscription_expired: 'user.two_factor_push.subscription_expired',
  },
  base64UrlToBytes: (s: string) => new Uint8Array(Buffer.from(s, 'base64url')),
  bytesToBase64Url: (b: Uint8Array) => Buffer.from(b).toString('base64url'),
  buildNumberMatchingPayload: (opts: {
    kind?: string;
    title: string;
    body: string;
    matchNumber: number;
    choices: number[];
    challengeToken: string;
  }) => ({
    kind: opts.kind ?? 'number_matching',
    title: opts.title,
    body: opts.body,
    matchNumber: opts.matchNumber,
    choices: opts.choices,
    challengeToken: opts.challengeToken,
  }),
  computeAccountSecurityTokenExpiry: (now: Date) => new Date(now.getTime() + 60 * 60 * 1000),
  generateAccountSecurityToken: () => ({
    plaintext: 'plaintext-token',
    hash: 'sha256-hash',
  }),
  generateMatchNumberChallenge: () => ({
    matchNumber: 42,
    choices: [10, 42, 77],
  }),
  hashAccountSecurityToken: (plaintext: string) => `sha256-${plaintext}`,
  logger: { info: vi.fn(), warn: vi.fn() },
  sendPushToSubscription: (opts: unknown) => mocks.sendPushToSubscription(opts),
  truncateClientIp: (raw: string | null) =>
    raw ? raw.split('.').slice(0, 2).join('.') + '.0.0' : null,
}));

vi.mock('@client/db', () => ({
  countActivePushSubscriptionsByUserId: vi.fn(),
  countActiveTrustedDevicesByUserId: vi.fn(),
  countActiveWebauthnCredentialsByUserId: vi.fn(),
  findPushSubscriptionById: (id: number) => mocks.findPushSubscriptionById(id),
  insertAccountSecurityToken: vi.fn(),
  insertPushSubscription: vi.fn(),
  listActivePushSubscriptionsByUserId: vi.fn(),
  loadActiveUser2faSecretByUserId: vi.fn(),
  markPushSubscriptionConfirmed: (opts: unknown) => mocks.markPushSubscriptionConfirmed(opts),
  redeemAccountSecurityTokenByHash: vi.fn(),
  softDeletePushSubscriptionById: vi.fn(),
  softDeletePushSubscriptionByEndpoint: (opts: unknown) =>
    mocks.softDeletePushSubscriptionByEndpoint(opts),
  touchPushSubscriptionLastUsedAt: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentVerifiedUserId.mockImplementation(() => mockedSessionUserId());
  mocks.cookies.get.mockReturnValue(undefined);
  mocks.signPushChallengeCookie.mockResolvedValue('signed.cookie.value');
  mocks.checkPushEnrollVerifyRateLimit.mockResolvedValue({ ok: true });
});

import {
  checkPushTestStatusAction,
  generatePushTestChallengeAction,
  verifyPushTestAtEnrollmentAction,
} from './actions';

const USER = { id: 42, email: 'alice@example.com', name: 'Alice', role: 'user' };
const SUBSCRIPTION = {
  id: 7,
  userId: 42,
  endpoint: 'https://fcm.googleapis.com/fcm/send/AAA',
  p256dhKey: Buffer.from([1, 2, 3]),
  authKey: Buffer.from([4, 5, 6]),
  deviceName: 'Chrome on macOS',
  userAgent: 'Mozilla/5.0',
  createdAt: new Date('2026-05-18T00:00:00Z'),
  lastUsedAt: null,
  confirmedAt: null,
  disabledAt: null,
};

function fd(entries: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.set(k, v);
  return f;
}

// ===========================================================================
// generatePushTestChallengeAction
// ===========================================================================

describe('generatePushTestChallengeAction', () => {
  it('happy path: mints challenge cookie + sends push + audits + returns matchNumber', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.findPushSubscriptionById.mockResolvedValue(SUBSCRIPTION);
    mocks.sendPushToSubscription.mockResolvedValue({ ok: true, statusCode: 201 });

    const result = await generatePushTestChallengeAction(undefined, fd({ subscription_id: '7' }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('enrollment_test_challenge_sent');
    expect(result.matchNumber).toBe(42);
    expect(result.subscriptionId).toBe(7);
    expect(mocks.cookies.set).toHaveBeenCalledWith(
      '__push_test_challenge',
      'signed.cookie.value',
      expect.objectContaining({ path: '/api/auth/push-test-verify' })
    );
    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'user.two_factor_push.enrollment_test_challenge_sent',
      })
    );
  });

  it('rejects when subscription belongs to a different user', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.findPushSubscriptionById.mockResolvedValue({ ...SUBSCRIPTION, userId: 999 });

    const result = await generatePushTestChallengeAction(undefined, fd({ subscription_id: '7' }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushSubscriptionNotFoundError');
  });

  it('rejects when subscription is disabled', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.findPushSubscriptionById.mockResolvedValue({
      ...SUBSCRIPTION,
      disabledAt: new Date(),
    });

    const result = await generatePushTestChallengeAction(undefined, fd({ subscription_id: '7' }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushSubscriptionNotFoundError');
  });

  it('rejects when rate-limited (shares enroll-verify budget)', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.checkPushEnrollVerifyRateLimit.mockResolvedValue({
      ok: false,
      kind: 'limited',
      retryAfterSeconds: 300,
    });

    const result = await generatePushTestChallengeAction(undefined, fd({ subscription_id: '7' }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushRateLimitedError');
    expect(mocks.checkPushSignInVerifyRateLimit).not.toHaveBeenCalled();
  });

  it('soft-deletes the row and reports send-failed on 410 Gone from provider', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.findPushSubscriptionById.mockResolvedValue(SUBSCRIPTION);
    mocks.sendPushToSubscription.mockResolvedValue({
      ok: false,
      kind: 'subscription_expired',
      statusCode: 410,
    });

    const result = await generatePushTestChallengeAction(undefined, fd({ subscription_id: '7' }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushTestSendFailedError');
    expect(mocks.softDeletePushSubscriptionByEndpoint).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: SUBSCRIPTION.endpoint })
    );
  });

  it('rejects when subscription_id is missing / non-numeric', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    const result = await generatePushTestChallengeAction(undefined, fd({}));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushSubscriptionNotFoundError');
  });
});

// ===========================================================================
// verifyPushTestAtEnrollmentAction
// ===========================================================================

describe('verifyPushTestAtEnrollmentAction', () => {
  const VALID_PAYLOAD = {
    userId: 42,
    matchNumber: 42,
    challengeTokenHash: 'sha256-plaintext-token',
    expiresAtMs: Date.now() + 60_000,
  };

  it('happy path: cookie + token + tappedNumber match → marks confirmed + audits', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42, email: USER.email, name: USER.name } });
    mocks.cookies.get.mockReturnValue({ value: 'cookie-value' });
    mocks.verifyPushChallengeCookie.mockResolvedValue({ kind: 'ok', payload: VALID_PAYLOAD });
    mocks.markPushSubscriptionConfirmed.mockResolvedValue({
      ok: true,
      kind: 'confirmed',
      affectedRows: 1,
    });

    const result = await verifyPushTestAtEnrollmentAction({
      tappedNumber: 42,
      challengeTokenPlaintext: 'plaintext-token',
      subscriptionId: 7,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('enrollment_test_confirmed');
    expect(result.subscriptionId).toBe(7);
    expect(mocks.markPushSubscriptionConfirmed).toHaveBeenCalledWith({
      id: 7,
      userId: 42,
      confirmedAt: expect.any(Date),
    });
    expect(mocks.cookies.delete).toHaveBeenCalledWith('__push_test_challenge');
    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'user.two_factor_push.enrollment_test_confirmed',
      })
    );
  });

  it('a session that is not fully verified (2FA pending, force-reauthed) cannot confirm', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.currentVerifiedUserId.mockResolvedValue(null);
    mocks.cookies.get.mockReturnValue({ value: 'cookie-value' });
    mocks.verifyPushChallengeCookie.mockResolvedValue({ kind: 'ok', payload: VALID_PAYLOAD });

    const result = await verifyPushTestAtEnrollmentAction({
      tappedNumber: 42,
      challengeTokenPlaintext: 'plaintext-token',
      subscriptionId: 7,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushNotSignedInError');
    expect(mocks.markPushSubscriptionConfirmed).not.toHaveBeenCalled();
  });

  it('cookie not found → PushTestChallengeNotFoundError', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.cookies.get.mockReturnValue(undefined);

    const result = await verifyPushTestAtEnrollmentAction({
      tappedNumber: 42,
      challengeTokenPlaintext: 'plaintext-token',
      subscriptionId: 7,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushTestChallengeNotFoundError');
  });

  it('cookie expired → PushTestChallengeExpiredError', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.cookies.get.mockReturnValue({ value: 'expired' });
    mocks.verifyPushChallengeCookie.mockResolvedValue({
      kind: 'expired',
      payload: VALID_PAYLOAD,
    });

    const result = await verifyPushTestAtEnrollmentAction({
      tappedNumber: 42,
      challengeTokenPlaintext: 'plaintext-token',
      subscriptionId: 7,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushTestChallengeExpiredError');
    expect(mocks.cookies.delete).toHaveBeenCalledWith('__push_test_challenge');
  });

  it('cookie HMAC invalid → PushTestChallengeNotFoundError', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.cookies.get.mockReturnValue({ value: 'tampered' });
    mocks.verifyPushChallengeCookie.mockResolvedValue({
      kind: 'invalid',
      reason: 'hmac mismatch',
    });

    const result = await verifyPushTestAtEnrollmentAction({
      tappedNumber: 42,
      challengeTokenPlaintext: 'plaintext-token',
      subscriptionId: 7,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushTestChallengeNotFoundError');
  });

  it('cookie userId mismatch (cross-user replay) → PushTestChallengeNotFoundError', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.cookies.get.mockReturnValue({ value: 'cross-user' });
    mocks.verifyPushChallengeCookie.mockResolvedValue({
      kind: 'ok',
      payload: { ...VALID_PAYLOAD, userId: 999 },
    });

    const result = await verifyPushTestAtEnrollmentAction({
      tappedNumber: 42,
      challengeTokenPlaintext: 'plaintext-token',
      subscriptionId: 7,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushTestChallengeNotFoundError');
  });

  it('challenge token hash mismatch → PushTestChallengeNotFoundError', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.cookies.get.mockReturnValue({ value: 'cookie' });
    mocks.verifyPushChallengeCookie.mockResolvedValue({
      kind: 'ok',
      payload: { ...VALID_PAYLOAD, challengeTokenHash: 'different-hash' },
    });

    const result = await verifyPushTestAtEnrollmentAction({
      tappedNumber: 42,
      challengeTokenPlaintext: 'plaintext-token',
      subscriptionId: 7,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushTestChallengeNotFoundError');
  });

  it('number mismatch → PushTestNumberMismatchError + audits mismatch', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.cookies.get.mockReturnValue({ value: 'cookie' });
    mocks.verifyPushChallengeCookie.mockResolvedValue({ kind: 'ok', payload: VALID_PAYLOAD });

    const result = await verifyPushTestAtEnrollmentAction({
      tappedNumber: 99,
      challengeTokenPlaintext: 'plaintext-token',
      subscriptionId: 7,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushTestNumberMismatchError');
    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'user.two_factor_push.enrollment_test_mismatch',
      })
    );
    expect(mocks.markPushSubscriptionConfirmed).not.toHaveBeenCalled();
  });

  it('rate-limited → PushRateLimitedError (shares enroll-verify budget)', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.checkPushEnrollVerifyRateLimit.mockResolvedValue({
      ok: false,
      kind: 'limited',
      retryAfterSeconds: 300,
    });

    const result = await verifyPushTestAtEnrollmentAction({
      tappedNumber: 42,
      challengeTokenPlaintext: 'plaintext-token',
      subscriptionId: 7,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushRateLimitedError');
  });

  it('confirm helper reports cross-user / disabled → PushSubscriptionNotFoundError (collapsed outcome)', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 42 } });
    mocks.cookies.get.mockReturnValue({ value: 'cookie' });
    mocks.verifyPushChallengeCookie.mockResolvedValue({ kind: 'ok', payload: VALID_PAYLOAD });
    mocks.markPushSubscriptionConfirmed.mockResolvedValue({
      ok: true,
      kind: 'not_found_or_cross_user_or_disabled',
      affectedRows: 0,
    });

    const result = await verifyPushTestAtEnrollmentAction({
      tappedNumber: 42,
      challengeTokenPlaintext: 'plaintext-token',
      subscriptionId: 7,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('PushSubscriptionNotFoundError');
  });
});

// ===========================================================================
// checkPushTestStatusAction
// ===========================================================================

describe('checkPushTestStatusAction', () => {
  it('returns confirmed when subscription.confirmedAt is non-null', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.findPushSubscriptionById.mockResolvedValue({
      ...SUBSCRIPTION,
      confirmedAt: new Date(),
    });
    const result = await checkPushTestStatusAction(undefined, fd({ subscription_id: '7' }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('confirmed');
  });

  it('returns pending when subscription.confirmedAt is null', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.findPushSubscriptionById.mockResolvedValue(SUBSCRIPTION);
    const result = await checkPushTestStatusAction(undefined, fd({ subscription_id: '7' }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('pending');
  });

  it('returns subscription_not_found for cross-user / missing / disabled', async () => {
    mocks.requireSignedInUser.mockResolvedValue(USER);
    mocks.findPushSubscriptionById.mockResolvedValue(null);
    const result = await checkPushTestStatusAction(undefined, fd({ subscription_id: '7' }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('subscription_not_found');
  });
});
