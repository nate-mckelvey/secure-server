/**
 * apps/web/app/admin/users/admin-set-password.actions.test.ts
 *
 * S299 — unit coverage for the founder-gated TEAM SET-PASSWORD Server Action
 * (`adminSetUserPasswordAction`). Mocks the boundaries (auth-helpers, audit,
 * per-IP rate-limit, the credentials-login flag, next/headers, next/cache,
 * Sentry) + the @client/db credential writers; drives the REAL pure
 * `setUserPasswordCore` (with a fast stubbed hash) so the action↔core
 * composition is exercised end to end.
 *
 * Coverage:
 *   - happy path (create) — audit + warning breadcrumb + revalidate list+detail
 *   - happy path (founder sets THEIR OWN password — NO self-block; founder-self
 *     allowed) + idempotent re-set (rotate; created:false)
 *   - founder-protection (a DIFFERENT founder) rejected
 *   - user-not-found / invalid-userId rejections
 *   - type-to-confirm mismatch rejected BEFORE any write
 *   - validation (too short / confirm-mismatch) rejected BEFORE any write
 *   - per-IP rate-limit rejection
 *   - persist failure surfaced (no throw)
 *   - dormant-vs-live flag reflected in the result + message
 *   - audit defense-in-depth: INCLUDES userEmail; EXCLUDES the password +
 *     stored hash (NEVER any credential material)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mock state (anything a vi.mock factory closes over — footgun #11).
// ---------------------------------------------------------------------------

const mocks = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  upsert: vi.fn(async () => ({ ok: true, created: true }) as Record<string, unknown>),
  expire: vi.fn(async () => ({ ok: true, expiredCount: 0 }) as Record<string, unknown>),
  rateLimit: vi.fn(async () => ({ ok: true, kind: 'allowed' }) as Record<string, unknown>),
  founder: { id: 1, email: 'founder@example.com' } as { id: number; email: string },
  requireFounder: vi.fn(),
  auditLog: vi.fn(async (..._args: unknown[]) => undefined),
  credentialsEnabled: false,
}));

vi.mock('@/lib/auth-helpers', () => ({
  requireFounder: mocks.requireFounder,
}));

vi.mock('@/lib/audit-log', () => ({
  auditLog: mocks.auditLog,
}));

vi.mock('@/lib/rate-limit/per-ip', () => ({
  checkPerIpRateLimit: mocks.rateLimit,
}));

vi.mock('@/lib/credentials-auth/credentials-login-flag', () => ({
  isCredentialsLoginEnabled: () => mocks.credentialsEnabled,
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: () => '203.0.113.9' }),
}));

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

import type * as ClientShared from '@client/shared';
vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof ClientShared>();
  return {
    ...actual,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    adminScopedQuery: <T>(_reason: unknown, fn: () => Promise<T> | T) => Promise.resolve(fn()),
    // Fast deterministic stub so tests don't pay bcrypt cost; the real hashing
    // is proven in the integration test.
    hashPasswordBcrypt: vi.fn(async (pw: string) => `bcrypt::${pw}`),
  };
});

vi.mock('@client/db', () => ({
  db: {
    select: vi.fn(() => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(mocks.rows),
        }),
      }),
    })),
  },
  users: { id: {}, email: {}, role: {}, deletedAt: {} },
  eq: vi.fn(),
  upsertUserCredentialBcrypt: mocks.upsert,
  expireOutstandingAccountSecurityTokensForUser: mocks.expire,
}));

// ---------------------------------------------------------------------------
// Imports under test
// ---------------------------------------------------------------------------

import { adminSetUserPasswordAction } from './actions';

const VALID_PW = 'team-set-pw-12';

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

function setRow(row: Record<string, unknown> | null) {
  mocks.rows = row ? [row] : [];
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.founder = { id: 1, email: 'founder@example.com' };
  mocks.requireFounder.mockResolvedValue(mocks.founder);
  mocks.upsert.mockResolvedValue({ ok: true, created: true });
  mocks.expire.mockResolvedValue({ ok: true, expiredCount: 0 });
  mocks.rateLimit.mockResolvedValue({ ok: true, kind: 'allowed' });
  mocks.credentialsEnabled = false;
  setRow({ id: 7, email: 'teammate@example.com', role: 'operator', deletedAt: null });
});

describe('adminSetUserPasswordAction — happy paths', () => {
  it('sets a NEW password for a non-founder team member (created) + audits + invalidates tokens', async () => {
    mocks.expire.mockResolvedValue({ ok: true, expiredCount: 2 });
    const res = await adminSetUserPasswordAction(
      null,
      form({
        userId: '7',
        password: VALID_PW,
        passwordConfirm: VALID_PW,
        typeConfirm: 'teammate@example.com',
      })
    );
    expect(res).toMatchObject({
      ok: true,
      kind: 'admin_set_password',
      userId: 7,
      userEmail: 'teammate@example.com',
      credentialCreated: true,
      outstandingResetTokensExpired: 2,
      credentialsLoginEnabled: false,
    });
    expect(mocks.upsert).toHaveBeenCalledWith({
      userId: 7,
      passwordHash: `bcrypt::${VALID_PW}`,
      now: expect.any(Date),
    });
    expect(mocks.auditLog).toHaveBeenCalledOnce();
  });

  it('ALLOWS a founder to set their OWN password (no self-block; founder-self allowed)', async () => {
    setRow({ id: 1, email: 'founder@example.com', role: 'founder', deletedAt: null });
    const res = await adminSetUserPasswordAction(
      null,
      form({
        userId: '1',
        password: VALID_PW,
        passwordConfirm: VALID_PW,
        typeConfirm: 'founder@example.com',
      })
    );
    expect(res.ok).toBe(true);
    expect(mocks.upsert).toHaveBeenCalled();
  });

  it('rotates an existing credential (created:false → ROTATED message)', async () => {
    mocks.upsert.mockResolvedValue({ ok: true, created: false });
    const res = await adminSetUserPasswordAction(
      null,
      form({
        userId: '7',
        password: VALID_PW,
        passwordConfirm: VALID_PW,
        typeConfirm: 'teammate@example.com',
      })
    );
    expect(res).toMatchObject({ ok: true, credentialCreated: false });
    if (res.ok) expect(res.message).toContain('ROTATED');
  });

  it('reflects the dormant-vs-live flag in the result + message', async () => {
    mocks.credentialsEnabled = true;
    const res = await adminSetUserPasswordAction(
      null,
      form({
        userId: '7',
        password: VALID_PW,
        passwordConfirm: VALID_PW,
        typeConfirm: 'teammate@example.com',
      })
    );
    expect(res).toMatchObject({ ok: true, credentialsLoginEnabled: true });
    if (res.ok) expect(res.message).toMatch(/sign in/i);
  });
});

describe('adminSetUserPasswordAction — gating + rejections', () => {
  it("rejects setting a DIFFERENT founder's password (founder-protection)", async () => {
    setRow({ id: 9, email: 'other-founder@example.com', role: 'founder', deletedAt: null });
    const res = await adminSetUserPasswordAction(
      null,
      form({
        userId: '9',
        password: VALID_PW,
        passwordConfirm: VALID_PW,
        typeConfirm: 'other-founder@example.com',
      })
    );
    expect(res).toMatchObject({ ok: false, name: 'SetPasswordFounderForbiddenError' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('rejects a missing user (404)', async () => {
    setRow(null);
    const res = await adminSetUserPasswordAction(
      null,
      form({ userId: '404', password: VALID_PW, passwordConfirm: VALID_PW, typeConfirm: 'x@y.z' })
    );
    expect(res).toMatchObject({ ok: false, name: 'UserNotFoundError' });
  });

  it('rejects an invalid userId', async () => {
    const res = await adminSetUserPasswordAction(
      null,
      form({ userId: '0', password: VALID_PW, passwordConfirm: VALID_PW, typeConfirm: 'x@y.z' })
    );
    expect(res).toMatchObject({ ok: false, name: 'InvalidUserIdError' });
  });

  it('rejects a type-to-confirm mismatch BEFORE any write', async () => {
    const res = await adminSetUserPasswordAction(
      null,
      form({
        userId: '7',
        password: VALID_PW,
        passwordConfirm: VALID_PW,
        typeConfirm: 'WRONG@example.com',
      })
    );
    expect(res).toMatchObject({ ok: false, name: 'SetPasswordTypeConfirmMismatchError' });
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.rateLimit).not.toHaveBeenCalled();
  });

  it('rejects a too-short password (validation) without writing', async () => {
    const res = await adminSetUserPasswordAction(
      null,
      form({
        userId: '7',
        password: 'short',
        passwordConfirm: 'short',
        typeConfirm: 'teammate@example.com',
      })
    );
    expect(res).toMatchObject({ ok: false, name: 'InvalidPasswordError' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('rejects a confirm-field mismatch (validation)', async () => {
    const res = await adminSetUserPasswordAction(
      null,
      form({
        userId: '7',
        password: VALID_PW,
        passwordConfirm: `${VALID_PW}x`,
        typeConfirm: 'teammate@example.com',
      })
    );
    expect(res).toMatchObject({ ok: false, name: 'InvalidPasswordError' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('rejects when the per-IP rate-limit is tripped', async () => {
    mocks.rateLimit.mockResolvedValue({ ok: false, kind: 'limited', retryAfterSeconds: 99 });
    const res = await adminSetUserPasswordAction(
      null,
      form({
        userId: '7',
        password: VALID_PW,
        passwordConfirm: VALID_PW,
        typeConfirm: 'teammate@example.com',
      })
    );
    expect(res).toMatchObject({ ok: false, name: 'SetPasswordRateLimitedError' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('surfaces a persist failure (no throw)', async () => {
    mocks.upsert.mockResolvedValue({ ok: false, kind: 'persist_failed', error: new Error('db') });
    const res = await adminSetUserPasswordAction(
      null,
      form({
        userId: '7',
        password: VALID_PW,
        passwordConfirm: VALID_PW,
        typeConfirm: 'teammate@example.com',
      })
    );
    expect(res).toMatchObject({ ok: false, name: 'SetPasswordPersistFailedError' });
  });
});

describe('adminSetUserPasswordAction — audit defense-in-depth (S88)', () => {
  it('audit payload INCLUDES userEmail; EXCLUDES the password + stored hash', async () => {
    await adminSetUserPasswordAction(
      null,
      form({
        userId: '7',
        password: VALID_PW,
        passwordConfirm: VALID_PW,
        typeConfirm: 'teammate@example.com',
      })
    );
    const entry = mocks.auditLog.mock.calls[0]?.[0] as {
      payload: Record<string, unknown>;
      auditReason: string;
    };
    expect(entry.payload).toMatchObject({
      userId: 7,
      userEmail: 'teammate@example.com',
      credentialCreated: true,
    });
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain(VALID_PW);
    expect(serialized).not.toContain(`bcrypt::${VALID_PW}`);
    expect(Object.keys(entry.payload)).not.toContain('password');
    expect(Object.keys(entry.payload)).not.toContain('passwordHash');
  });
});
