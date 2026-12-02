/**
 * packages/db/src/user-credentials.test.ts
 *
 * S255 Path PE-2 — persistence-layer tests for the credentials sign-in
 * path. Mirrors the legacy-clients-archive.test.ts vi.hoisted + vi.mock
 * pattern: the drizzle chains are faked, the SET payloads + WHERE shapes
 * are captured, and the discriminated outcomes are pinned.
 *
 * LOAD-BEARING pins:
 *   - every call routes through adminScopedQuery (pre-auth path has no
 *     session context — the account_security_tokens precedent).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  selectRows: vi.fn(() => [] as unknown[]),
  updateSet: vi.fn(),
  updateWhere: vi.fn(),
  updateResult: vi.fn(() => [{ affectedRows: 1 }] as unknown),
  updateThrows: vi.fn(() => false),
  selectThrows: vi.fn(() => false),
  insertValues: vi.fn(),
  insertOnDupSet: vi.fn(),
  insertResult: vi.fn(() => [{ affectedRows: 1 }] as unknown),
  insertThrows: vi.fn(() => false),
  adminScopedQuery: vi.fn(),
}));

vi.mock('./index', () => ({
  db: {
    select: (_cols?: unknown) => ({
      from: () => {
        const terminal = {
          where: () => ({
            limit: () => {
              if (mocks.selectThrows()) return Promise.reject(new Error('db down'));
              return Promise.resolve(mocks.selectRows());
            },
          }),
        };
        // findCredentialsLoginAccountByEmail joins; the S256
        // findPasswordResetUserByEmail selects users directly — the mock
        // supports both chains off from().
        return { innerJoin: () => terminal, ...terminal };
      },
    }),
    update: () => ({
      set: (state: unknown) => {
        mocks.updateSet(state);
        return {
          where: (cond: unknown) => {
            mocks.updateWhere(cond);
            if (mocks.updateThrows()) return Promise.reject(new Error('db down'));
            return Promise.resolve(mocks.updateResult());
          },
        };
      },
    }),
    insert: () => ({
      values: (vals: unknown) => {
        mocks.insertValues(vals);
        return {
          onDuplicateKeyUpdate: (opts: unknown) => {
            mocks.insertOnDupSet(opts);
            if (mocks.insertThrows()) return Promise.reject(new Error('db down'));
            return Promise.resolve(mocks.insertResult());
          },
        };
      },
    }),
  },
}));

vi.mock('./schema/users', () => ({
  users: {
    id: 'users.id',
    email: 'users.email',
    name: 'users.name',
    image: 'users.image',
    role: 'users.role',
    deletedAt: 'users.deleted_at',
  },
}));

vi.mock('./schema/user_credentials', () => ({
  userCredentials: {
    id: 'user_credentials.id',
    userId: 'user_credentials.user_id',
    passwordHash: 'user_credentials.password_hash',
    hashScheme: 'user_credentials.hash_scheme',
    failedAttemptCount: 'user_credentials.failed_attempt_count',
    lockedUntil: 'user_credentials.locked_until',
  },
}));

vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ __and__: args }),
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
}));

vi.mock('@client/shared', () => ({
  adminScopedQuery: (reason: unknown, fn: () => Promise<unknown>) => {
    mocks.adminScopedQuery(reason);
    return fn();
  },
}));

import {
  findCredentialsLoginAccountByEmail,
  findPasswordResetUserByEmail,
  persistCredentialsLoginFailure,
  resetCredentialsLoginFailures,
  upsertUserCredentialBcrypt,
} from './user-credentials';

const NOW = new Date('2026-06-12T17:00:00.000Z');

const ACCOUNT_ROW = {
  userId: 42,
  email: 'legacy@example.com',
  name: 'Legacy User',
  image: null,
  role: 'client_user',
  userDeletedAt: null,
  credentialId: 7,
  passwordHash: '$2y$10$' + 'a'.repeat(53),
  hashScheme: 'bcrypt',
  failedAttemptCount: 0,
  lockedUntil: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.selectRows.mockReturnValue([]);
  mocks.updateResult.mockReturnValue([{ affectedRows: 1 }]);
  mocks.updateThrows.mockReturnValue(false);
  mocks.selectThrows.mockReturnValue(false);
  mocks.insertResult.mockReturnValue([{ affectedRows: 1 }]);
  mocks.insertThrows.mockReturnValue(false);
});

describe('findCredentialsLoginAccountByEmail', () => {
  it('returns account: null when no user/credential pair matches', async () => {
    const result = await findCredentialsLoginAccountByEmail('nobody@example.com');
    expect(result).toEqual({ ok: true, account: null });
  });

  it('returns the joined account row when present', async () => {
    mocks.selectRows.mockReturnValue([ACCOUNT_ROW]);
    const result = await findCredentialsLoginAccountByEmail('legacy@example.com');
    expect(result).toEqual({ ok: true, account: ACCOUNT_ROW });
  });

  it('routes through adminScopedQuery (pre-auth path, no session context)', async () => {
    await findCredentialsLoginAccountByEmail('legacy@example.com');
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('credentials_login.account_lookup');
  });

  it('returns lookup_failed (never throws) on db error', async () => {
    mocks.selectThrows.mockReturnValue(true);
    const result = await findCredentialsLoginAccountByEmail('legacy@example.com');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe('lookup_failed');
  });
});

describe('persistCredentialsLoginFailure', () => {
  it('persists the applied counter + lockout state with updated_at', async () => {
    const lockedUntil = new Date(NOW.getTime() + 15 * 60 * 1000);
    const result = await persistCredentialsLoginFailure({
      credentialId: 7,
      failedAttemptCount: 5,
      lockedUntil,
      now: NOW,
    });
    expect(result).toEqual({ ok: true });
    expect(mocks.updateSet).toHaveBeenCalledWith({
      failedAttemptCount: 5,
      lockedUntil,
      updatedAt: NOW,
    });
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('credentials_login.record_failure');
  });

  it('returns persist_failed (never throws) on db error', async () => {
    mocks.updateThrows.mockReturnValue(true);
    const result = await persistCredentialsLoginFailure({
      credentialId: 7,
      failedAttemptCount: 1,
      lockedUntil: null,
      now: NOW,
    });
    expect(result.ok).toBe(false);
  });
});

describe('resetCredentialsLoginFailures', () => {
  it('zeroes the counter and clears the lockout', async () => {
    const result = await resetCredentialsLoginFailures({ credentialId: 7, now: NOW });
    expect(result).toEqual({ ok: true });
    expect(mocks.updateSet).toHaveBeenCalledWith({
      failedAttemptCount: 0,
      lockedUntil: null,
      updatedAt: NOW,
    });
  });
});

// ---------------------------------------------------------------------------
// S256 PE-3 — findPasswordResetUserByEmail (users-only lookup; no
// user_credentials join — never-imported users are valid reset subjects)
// ---------------------------------------------------------------------------

describe('findPasswordResetUserByEmail', () => {
  const USER_ROW = {
    userId: 42,
    email: 'legacy@example.com',
    name: 'Legacy User',
    deletedAt: null,
  };

  it('returns user: null when no users row matches', async () => {
    const result = await findPasswordResetUserByEmail('nobody@example.com');
    expect(result).toEqual({ ok: true, user: null });
  });

  it('returns the users row when present (no credential row required)', async () => {
    mocks.selectRows.mockReturnValue([USER_ROW]);
    const result = await findPasswordResetUserByEmail('legacy@example.com');
    expect(result).toEqual({ ok: true, user: USER_ROW });
  });

  it('routes through adminScopedQuery (pre-auth path)', async () => {
    await findPasswordResetUserByEmail('legacy@example.com');
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('credentials_password_reset.user_lookup');
  });

  it('returns lookup_failed (never throws) on db error', async () => {
    mocks.selectThrows.mockReturnValue(true);
    const result = await findPasswordResetUserByEmail('legacy@example.com');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe('lookup_failed');
  });
});

// ---------------------------------------------------------------------------
// S256 PE-3 — upsertUserCredentialBcrypt (reset-flow credential write)
// ---------------------------------------------------------------------------

describe('upsertUserCredentialBcrypt', () => {
  const NEW_HASH = '$2b$10$abcdefghijklmnopqrstuvABCDEFGHIJKLMNOPQRSTUV123456789012';

  it('INSERT path: never-imported user mints their first credential (created=true)', async () => {
    mocks.insertResult.mockReturnValue([{ affectedRows: 1 }]);

    const result = await upsertUserCredentialBcrypt({
      userId: 42,
      passwordHash: NEW_HASH,
      now: NOW,
    });

    expect(result).toEqual({ ok: true, created: true });
    expect(mocks.insertValues).toHaveBeenCalledWith({
      userId: 42,
      passwordHash: NEW_HASH,
      hashScheme: 'bcrypt',
      importedFromLegacyAt: null,
      failedAttemptCount: 0,
      lockedUntil: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith(
      'credentials_password_reset.upsert_credential'
    );
  });

  it('UPDATE path: existing credential replaced + lockout cleared; imported_from_legacy_at UNTOUCHED (created=false)', async () => {
    mocks.insertResult.mockReturnValue([{ affectedRows: 2 }]);

    const result = await upsertUserCredentialBcrypt({
      userId: 42,
      passwordHash: NEW_HASH,
      now: NOW,
    });

    expect(result).toEqual({ ok: true, created: false });
    const dupOpts = mocks.insertOnDupSet.mock.calls[0]?.[0] as { set: Record<string, unknown> };
    expect(dupOpts.set).toEqual({
      passwordHash: NEW_HASH,
      hashScheme: 'bcrypt',
      failedAttemptCount: 0,
      lockedUntil: null,
      updatedAt: NOW,
    });
    // LOAD-BEARING: provenance is historical fact — the update SET must
    // never touch imported_from_legacy_at (or created_at).
    expect(Object.keys(dupOpts.set)).not.toContain('importedFromLegacyAt');
    expect(Object.keys(dupOpts.set)).not.toContain('createdAt');
  });

  it('a reset ends a lockout: both paths land failedAttemptCount=0 + lockedUntil=null', async () => {
    await upsertUserCredentialBcrypt({ userId: 42, passwordHash: NEW_HASH, now: NOW });

    const insertVals = mocks.insertValues.mock.calls[0]?.[0] as Record<string, unknown>;
    const dupOpts = mocks.insertOnDupSet.mock.calls[0]?.[0] as { set: Record<string, unknown> };
    expect(insertVals.failedAttemptCount).toBe(0);
    expect(insertVals.lockedUntil).toBeNull();
    expect(dupOpts.set.failedAttemptCount).toBe(0);
    expect(dupOpts.set.lockedUntil).toBeNull();
  });

  it('returns persist_failed (never throws) on db error', async () => {
    mocks.insertThrows.mockReturnValue(true);
    const result = await upsertUserCredentialBcrypt({
      userId: 42,
      passwordHash: NEW_HASH,
      now: NOW,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.kind).toBe('persist_failed');
  });
});
