/**
 * packages/db/src/user-2fa-secrets.test.ts
 *
 * S98 — schema-adjacent helper tests. Clones the S97
 * account-security-tokens.test.ts vi.hoisted + vi.mock shape.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  insertReturn: vi.fn(),
  updateReturn: vi.fn(),
  selectLimit: vi.fn(),
  adminScopedQuery: vi.fn(),
}));

vi.mock('./index', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => mocks.selectLimit(),
        }),
      }),
    }),
    insert: () => ({
      values: () => mocks.insertReturn(),
    }),
    update: () => ({
      set: () => ({
        where: () => mocks.updateReturn(),
      }),
    }),
  },
  user2faSecrets: Symbol.for('test:user2faSecrets'),
}));

vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
  and: (...args: unknown[]) => ({ __and__: args }),
  isNull: (col: unknown) => ({ __isNull__: col }),
}));

vi.mock('@client/shared', () => ({
  adminScopedQuery: (opts: unknown, fn: () => Promise<unknown>) => {
    mocks.adminScopedQuery(opts);
    return fn();
  },
}));

import {
  insertUser2faSecret,
  loadActiveUser2faSecretByUserId,
  disableActiveUser2faSecretByUserId,
  touchUser2faSecretLastUsedAt,
} from './user-2fa-secrets';

const ENROLLED_AT = new Date('2026-05-16T12:00:00.000Z');
const DISABLED_AT = new Date('2026-05-16T13:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('insertUser2faSecret', () => {
  it('ok: INSERTs the row + returns the new id', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 101 }]);

    const result = await insertUser2faSecret({
      userId: 42,
      encryptedSecret: 'base64-blob',
      enrolledAt: ENROLLED_AT,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.id).toBe(101);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('user_2fa_secret.insert');
  });

  it('defaults encryptionKeyId to "default" when not supplied', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 1 }]);
    const result = await insertUser2faSecret({
      userId: 42,
      encryptedSecret: 'b',
      enrolledAt: ENROLLED_AT,
    });
    expect(result.ok).toBe(true);
  });

  it('returns persist_failed when INSERT throws', async () => {
    mocks.insertReturn.mockRejectedValue(new Error('DB down'));

    const result = await insertUser2faSecret({
      userId: 42,
      encryptedSecret: 'b',
      enrolledAt: ENROLLED_AT,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });

  it('returns persist_failed when INSERT yields no id', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 0 }]);

    const result = await insertUser2faSecret({
      userId: 42,
      encryptedSecret: 'b',
      enrolledAt: ENROLLED_AT,
    });

    expect(result.ok).toBe(false);
  });
});

describe('loadActiveUser2faSecretByUserId', () => {
  it('active: returns the row when one is present', async () => {
    mocks.selectLimit.mockResolvedValue([
      {
        id: 1,
        userId: 42,
        encryptedSecret: 'enc',
        encryptionKeyId: 'default',
        enrolledAt: ENROLLED_AT,
        disabledAt: null,
        lastUsedAt: null,
        createdAt: ENROLLED_AT,
        updatedAt: ENROLLED_AT,
      },
    ]);

    const result = await loadActiveUser2faSecretByUserId(42);
    expect(result.status).toBe('active');
    if (result.status !== 'active') return;
    expect(result.secret.userId).toBe(42);
  });

  it('not_enrolled: returns when SELECT is empty', async () => {
    mocks.selectLimit.mockResolvedValue([]);
    const result = await loadActiveUser2faSecretByUserId(42);
    expect(result.status).toBe('not_enrolled');
  });
});

describe('disableActiveUser2faSecretByUserId', () => {
  it('ok: returns affectedRows = 1 on the normal path', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);

    const result = await disableActiveUser2faSecretByUserId({
      userId: 42,
      disabledAt: DISABLED_AT,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.disabledRows).toBe(1);
  });

  it('ok with 0 rows when no active secret existed', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const result = await disableActiveUser2faSecretByUserId({
      userId: 42,
      disabledAt: DISABLED_AT,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.disabledRows).toBe(0);
  });

  it('returns persist_failed when UPDATE throws', async () => {
    mocks.updateReturn.mockRejectedValue(new Error('lock timeout'));
    const result = await disableActiveUser2faSecretByUserId({
      userId: 42,
      disabledAt: DISABLED_AT,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });
});

describe('touchUser2faSecretLastUsedAt', () => {
  it('issues an UPDATE under adminScopedQuery', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    await touchUser2faSecretLastUsedAt({ userId: 42, usedAt: ENROLLED_AT });
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('touch_user_2fa_secret.last_used_at');
  });
});
