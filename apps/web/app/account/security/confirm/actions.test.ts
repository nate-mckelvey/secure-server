/**
 * apps/web/app/account/security/confirm/actions.test.ts
 *
 * S97 — confirmSelfServiceForceReauthAction coverage. Cross-cutting axes:
 *   - Happy path: redeem ok + session_version_bump + unstable_update +
 *     audit + revalidate
 *   - already_redeemed: idempotent path; NO re-bump; NO re-update call
 *   - Expired / not_found / missing token paths
 *   - SAME-SESSION-PRESERVATION: unstable_update IS called when current
 *     session matches token's userId
 *   - Cross-user isolation: unstable_update NOT called when current
 *     session belongs to a different user
 *   - No-session case: unstable_update NOT called when there's no current
 *     session (auth() returns null)
 *   - Session-bump failure → ForceReauthSessionBumpFailedError
 *   - Audit-log defense-in-depth: INCLUDES tokenId + truncatedIp +
 *     userId; EXCLUDES plaintext + userEmail (already on .requested row)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as SharedModule from '@client/shared';

const mocks = vi.hoisted(() => ({
  redeemAccountSecurityTokenByHash: vi.fn(),
  usersUpdate: vi.fn(),
  auth: vi.fn(),
  unstable_update: vi.fn(),
  auditLog: vi.fn(),
  headersGet: vi.fn(),
  revalidatePath: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
  sentryCaptureException: vi.fn(),
  loggerInfo: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => mocks.headersGet(n) }),
}));

vi.mock('next/cache', () => ({
  revalidatePath: (...args: unknown[]) => mocks.revalidatePath(...args),
}));

vi.mock('@sentry/nextjs', () => ({
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
}));

vi.mock('@/auth', () => ({
  auth: () => mocks.auth(),
  unstable_update: (...args: unknown[]) => mocks.unstable_update(...args),
}));

vi.mock('@/lib/audit-log', () => ({
  auditLog: (...args: unknown[]) => mocks.auditLog(...args),
}));

vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedModule>();
  return {
    ...actual,
    adminScopedQuery: <T>(_r: unknown, fn: () => Promise<T>) => fn(),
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
  redeemAccountSecurityTokenByHash: (opts: unknown) => mocks.redeemAccountSecurityTokenByHash(opts),
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
}));

import { confirmSelfServiceForceReauthAction } from './actions';
import { hashAccountSecurityToken } from '@client/shared';

const TOKEN_PLAINTEXT = 'plaintext-token-43ch-base64url-test-xxxXYZ7';
const HASH = hashAccountSecurityToken(TOKEN_PLAINTEXT);

function makeFormData(token: string | null): FormData {
  const fd = new FormData();
  if (token !== null) fd.set('token', token);
  return fd;
}

function makeOkToken(userId = 42) {
  return {
    id: 77,
    tokenHash: HASH,
    userId,
    kind: 'self_service_force_reauth' as const,
    requestSource: 'self_service' as const,
    requestedIp: '203.0.0.0/16',
    issuedAt: new Date('2026-05-16T12:00:00.000Z'),
    expiresAt: new Date('2026-05-16T13:00:00.000Z'),
    redeemedAt: null,
    redeemedIp: null,
    createdAt: new Date('2026-05-16T12:00:00.000Z'),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.headersGet.mockImplementation((name: string) =>
    name === 'x-forwarded-for' ? '198.51.100.42' : null
  );
  mocks.usersUpdate.mockResolvedValue([{ affectedRows: 1 }]);
  mocks.auth.mockResolvedValue({ user: { id: '42' } });
  mocks.unstable_update.mockResolvedValue(null);
});

describe('confirmSelfServiceForceReauthAction — happy path', () => {
  it('just_redeemed: redeem + bump + unstable_update + audit + revalidate', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'ok',
      previousRedeemedAt: null,
      token: makeOkToken(42),
    });

    const result = await confirmSelfServiceForceReauthAction(
      undefined,
      makeFormData(TOKEN_PLAINTEXT)
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('just_redeemed');
    if (result.kind !== 'just_redeemed') return;
    expect(result.userId).toBe(42);

    // Hash was forwarded
    const redeemCall = mocks.redeemAccountSecurityTokenByHash.mock.calls[0]?.[0] as {
      hash: string;
      redeemedIp: string | null;
    };
    expect(redeemCall.hash).toBe(HASH);
    expect(redeemCall.redeemedIp).toBe('198.51.0.0/16');

    // session_version_bumped_at UPDATE was issued
    expect(mocks.usersUpdate).toHaveBeenCalledTimes(1);

    // unstable_update was called (same-session-preservation)
    expect(mocks.unstable_update).toHaveBeenCalledTimes(1);

    // Audit row
    expect(mocks.auditLog).toHaveBeenCalledTimes(1);
    const auditCall = mocks.auditLog.mock.calls[0]?.[0] as {
      actionType: string;
      payload: Record<string, unknown>;
    };
    expect(auditCall.actionType).toBe('user.session.force_reauth.confirmed');
    expect(auditCall.payload.userId).toBe(42);
    expect(auditCall.payload.accountSecurityTokenId).toBe(77);
    expect(auditCall.payload.redeemedIp).toBe('198.51.0.0/16');
    expect(auditCall.payload.requestSource).toBe('self_service');

    // Revalidate the request page so it re-renders
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/account/security');
  });

  it('LOAD-BEARING: audit payload does NOT include plaintext token', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'ok',
      previousRedeemedAt: null,
      token: makeOkToken(42),
    });

    await confirmSelfServiceForceReauthAction(undefined, makeFormData(TOKEN_PLAINTEXT));

    const auditCall = mocks.auditLog.mock.calls[0]?.[0] as {
      payload: Record<string, unknown>;
    };
    const serialized = JSON.stringify(auditCall.payload);
    expect(serialized).not.toContain(TOKEN_PLAINTEXT);
  });

  it('audit payload EXCLUDES userEmail (already on .requested row)', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'ok',
      previousRedeemedAt: null,
      token: makeOkToken(42),
    });

    await confirmSelfServiceForceReauthAction(undefined, makeFormData(TOKEN_PLAINTEXT));

    const auditCall = mocks.auditLog.mock.calls[0]?.[0] as {
      payload: Record<string, unknown>;
    };
    expect(auditCall.payload).not.toHaveProperty('userEmail');
    expect(auditCall.payload).not.toHaveProperty('name');
    expect(auditCall.payload).not.toHaveProperty('role');
  });
});

describe('confirmSelfServiceForceReauthAction — SAME-SESSION-PRESERVATION', () => {
  it('refreshes current session when current user MATCHES token subject', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'ok',
      previousRedeemedAt: null,
      token: makeOkToken(42),
    });
    mocks.auth.mockResolvedValue({ user: { id: '42' } });

    await confirmSelfServiceForceReauthAction(undefined, makeFormData(TOKEN_PLAINTEXT));

    expect(mocks.unstable_update).toHaveBeenCalledTimes(1);
  });

  it('does NOT refresh when current user is DIFFERENT (forwarded-link case)', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'ok',
      previousRedeemedAt: null,
      token: makeOkToken(42),
    });
    // Current session belongs to user 99 (a different user clicked the
    // link — possibly a forwarded email or shared device).
    mocks.auth.mockResolvedValue({ user: { id: '99' } });

    await confirmSelfServiceForceReauthAction(undefined, makeFormData(TOKEN_PLAINTEXT));

    expect(mocks.unstable_update).not.toHaveBeenCalled();
    // The bump for user 42 still happened
    expect(mocks.usersUpdate).toHaveBeenCalledTimes(1);
  });

  it('does NOT refresh when there is no current session', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'ok',
      previousRedeemedAt: null,
      token: makeOkToken(42),
    });
    mocks.auth.mockResolvedValue(null);

    await confirmSelfServiceForceReauthAction(undefined, makeFormData(TOKEN_PLAINTEXT));

    expect(mocks.unstable_update).not.toHaveBeenCalled();
  });

  it('refresh failure does not fail the confirm', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'ok',
      previousRedeemedAt: null,
      token: makeOkToken(42),
    });
    mocks.unstable_update.mockRejectedValue(new Error('cookie store unavailable'));

    const result = await confirmSelfServiceForceReauthAction(
      undefined,
      makeFormData(TOKEN_PLAINTEXT)
    );

    expect(result.ok).toBe(true);
    // Sentry captured the refresh failure
    expect(mocks.sentryCaptureException).toHaveBeenCalled();
  });
});

describe('confirmSelfServiceForceReauthAction — idempotent + error paths', () => {
  it('already_redeemed: no bump, no audit, returns idempotent ok', async () => {
    const earlier = new Date('2026-05-16T12:15:00.000Z');
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'already_redeemed',
      previousRedeemedAt: earlier,
      token: makeOkToken(42),
    });

    const result = await confirmSelfServiceForceReauthAction(
      undefined,
      makeFormData(TOKEN_PLAINTEXT)
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('already_redeemed');
    if (result.kind !== 'already_redeemed') return;
    expect(result.previousRedeemedAt).toBe(earlier.toISOString());

    expect(mocks.usersUpdate).not.toHaveBeenCalled();
    expect(mocks.auditLog).not.toHaveBeenCalled();
    expect(mocks.unstable_update).not.toHaveBeenCalled();
  });

  it('expired: returns typed error; no bump, no audit', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'expired',
      token: { ...makeOkToken(42), expiresAt: new Date('2026-05-16T11:00:00.000Z') },
    });

    const result = await confirmSelfServiceForceReauthAction(
      undefined,
      makeFormData(TOKEN_PLAINTEXT)
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('ForceReauthTokenExpiredError');
    expect(mocks.usersUpdate).not.toHaveBeenCalled();
    expect(mocks.auditLog).not.toHaveBeenCalled();
  });

  it('not_found: returns typed error', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({ kind: 'not_found' });

    const result = await confirmSelfServiceForceReauthAction(
      undefined,
      makeFormData(TOKEN_PLAINTEXT)
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('ForceReauthTokenNotFoundError');
  });

  it('missing token: returns typed error; no redeem call', async () => {
    const result = await confirmSelfServiceForceReauthAction(undefined, makeFormData(null));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('MissingForceReauthTokenError');
    expect(mocks.redeemAccountSecurityTokenByHash).not.toHaveBeenCalled();
  });

  it('empty/whitespace token: returns typed error', async () => {
    const result = await confirmSelfServiceForceReauthAction(undefined, makeFormData('   '));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('MissingForceReauthTokenError');
  });

  it('session-bump UPDATE throws → ForceReauthSessionBumpFailedError', async () => {
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue({
      kind: 'ok',
      previousRedeemedAt: null,
      token: makeOkToken(42),
    });
    mocks.usersUpdate.mockRejectedValue(new Error('db unavailable'));

    const result = await confirmSelfServiceForceReauthAction(
      undefined,
      makeFormData(TOKEN_PLAINTEXT)
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('ForceReauthSessionBumpFailedError');
    // unstable_update not called when bump failed
    expect(mocks.unstable_update).not.toHaveBeenCalled();
  });
});
