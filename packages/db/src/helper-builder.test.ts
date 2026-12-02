/**
 * packages/db/src/helper-builder.test.ts
 *
 * S103 — Tests for the helper-builder factory, locked in by the first
 * consumer (user_trusted_devices). Validates the 7 canonical surfaces
 * (insertOne / findByPK / listByOwnerActive / countByOwnerActive /
 * softDeleteByPK / hardDeleteAllByOwner / touchLastUsedAt) against the
 * Drizzle query-builder shape with vi-mocked db and column descriptors.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  insertReturn: vi.fn(),
  updateReturn: vi.fn(),
  deleteReturn: vi.fn(),
  selectLimit: vi.fn(),
  selectWhere: vi.fn(),
  adminScopedQuery: vi.fn(),
}));

function makeWhereTerminal(getValue: () => unknown, limit?: () => unknown) {
  const v = getValue();
  const promise = Promise.resolve(v === undefined ? [] : v);
  return Object.assign(promise, {
    limit: limit ?? (() => Promise.resolve([])),
  });
}

vi.mock('./index', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () =>
          makeWhereTerminal(
            () => mocks.selectWhere(),
            () => mocks.selectLimit()
          ),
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
    delete: () => ({
      where: () => mocks.deleteReturn(),
    }),
  },
}));

vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
  and: (...args: unknown[]) => ({ __and__: args }),
  isNull: (col: unknown) => ({ __isNull__: col }),
  count: () => ({ __count__: true }),
}));

vi.mock('@client/shared', () => ({
  adminScopedQuery: (reason: unknown, fn: () => Promise<unknown>) => {
    mocks.adminScopedQuery(reason);
    return fn();
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
});

import { buildCrudHelpers, HELPER_BUILDER_VERSION } from './helper-builder';

const fakeTable = { __table__: 'user_trusted_devices_fake' } as never;
const fakeId = Symbol.for('test:col:id');
const fakeUserId = Symbol.for('test:col:user_id');
const fakeDisabledAt = Symbol.for('test:col:disabled_at');
const fakeLastUsedAt = Symbol.for('test:col:last_used_at');

function buildFactory() {
  return buildCrudHelpers<typeof fakeTable, { id: number; userId: number }>({
    reasonPrefix: 'test_factory',
    table: fakeTable,
    primaryKeyColumn: fakeId as never,
    softDeleteColumn: fakeDisabledAt as never,
    softDeleteJsKey: 'disabledAt',
    tenantColumn: fakeUserId as never,
    touchTimestampColumn: fakeLastUsedAt as never,
    touchTimestampJsKey: 'lastUsedAt',
  });
}

describe('HELPER_BUILDER_VERSION', () => {
  it('is 1 (S103 IMPLEMENTED; was 0 SKELETON at S102)', () => {
    expect(HELPER_BUILDER_VERSION).toBe(1);
  });
});

describe('buildCrudHelpers.insertOne', () => {
  it('ok: INSERTs + returns the new id', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 101 }]);
    const f = buildFactory();
    const result = await f.insertOne({ userId: 42, tokenHash: 'hash' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.id).toBe(101);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('test_factory.insert');
  });

  it('persist_failed: throw bubbles to discriminated error', async () => {
    mocks.insertReturn.mockRejectedValue(new Error('DB down'));
    const f = buildFactory();
    const result = await f.insertOne({ userId: 42 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });

  it('persist_failed: insertId=0 (driver oddity) flagged', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 0 }]);
    const f = buildFactory();
    const result = await f.insertOne({});
    expect(result.ok).toBe(false);
  });

  it('persist_failed: empty result array (driver oddity) flagged', async () => {
    mocks.insertReturn.mockResolvedValue([]);
    const f = buildFactory();
    const result = await f.insertOne({});
    expect(result.ok).toBe(false);
  });
});

describe('buildCrudHelpers.findByPK', () => {
  it('returns the row when found', async () => {
    mocks.selectLimit.mockResolvedValue([{ id: 1, userId: 42 }]);
    const f = buildFactory();
    const row = await f.findByPK(1);
    expect(row).toEqual({ id: 1, userId: 42 });
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('test_factory.find_by_pk');
  });

  it('returns null when no row found', async () => {
    mocks.selectLimit.mockResolvedValue([]);
    const f = buildFactory();
    const row = await f.findByPK(999);
    expect(row).toBeNull();
  });
});

describe('buildCrudHelpers.listByOwnerActive', () => {
  it('returns rows filtered by ownerId + non-soft-deleted', async () => {
    mocks.selectWhere.mockResolvedValue([{ id: 1, userId: 42 }]);
    const f = buildFactory();
    const rows = await f.listByOwnerActive(42);
    expect(rows).toHaveLength(1);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('test_factory.list_by_owner_active');
  });
});

describe('buildCrudHelpers.countByOwnerActive', () => {
  it('returns the integer count from rows[0].n', async () => {
    mocks.selectWhere.mockResolvedValue([{ n: 3 }]);
    const f = buildFactory();
    const result = await f.countByOwnerActive(42);
    expect(result).toBe(3);
  });

  it('returns 0 when row count is non-numeric', async () => {
    mocks.selectWhere.mockResolvedValue([{ n: null }]);
    const f = buildFactory();
    const result = await f.countByOwnerActive(42);
    expect(result).toBe(0);
  });

  it('returns 0 when empty result', async () => {
    mocks.selectWhere.mockResolvedValue([]);
    const f = buildFactory();
    const result = await f.countByOwnerActive(42);
    expect(result).toBe(0);
  });
});

describe('buildCrudHelpers.softDeleteByPK', () => {
  it('ok: disabledRows=1 on the normal path', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    const f = buildFactory();
    const result = await f.softDeleteByPK({ pk: 1, ownerId: 42, disabledAt: new Date() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.disabledRows).toBe(1);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('test_factory.soft_delete_by_pk');
  });

  it('user-scope mismatch returns disabledRows=0 (id belongs to other user)', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const f = buildFactory();
    const result = await f.softDeleteByPK({ pk: 999, ownerId: 42, disabledAt: new Date() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.disabledRows).toBe(0);
  });

  it('persist_failed on UPDATE throw', async () => {
    mocks.updateReturn.mockRejectedValue(new Error('lock'));
    const f = buildFactory();
    const result = await f.softDeleteByPK({ pk: 1, ownerId: 42, disabledAt: new Date() });
    expect(result.ok).toBe(false);
  });
});

describe('buildCrudHelpers.hardDeleteAllByOwner', () => {
  it('ok: deletedRows=N on the normal path', async () => {
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 5 }]);
    const f = buildFactory();
    const result = await f.hardDeleteAllByOwner(42);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(5);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('test_factory.hard_delete_all_by_owner');
  });

  it('ok: idempotent re-run returns deletedRows=0', async () => {
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const f = buildFactory();
    const result = await f.hardDeleteAllByOwner(42);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(0);
  });

  it('persist_failed on DELETE throw', async () => {
    mocks.deleteReturn.mockRejectedValue(new Error('fk constraint'));
    const f = buildFactory();
    const result = await f.hardDeleteAllByOwner(42);
    expect(result.ok).toBe(false);
  });
});

describe('buildCrudHelpers.touchLastUsedAt', () => {
  it('ok: touchedRows=1 on the normal path', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    const f = buildFactory();
    const result = await f.touchLastUsedAt({ pk: 1, usedAt: new Date() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.touchedRows).toBe(1);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('test_factory.touch_last_used_at');
  });

  it('returns not_configured error when touch column not supplied', async () => {
    const f = buildCrudHelpers<typeof fakeTable, { id: number }>({
      reasonPrefix: 'no_touch',
      table: fakeTable,
      primaryKeyColumn: fakeId as never,
      softDeleteColumn: fakeDisabledAt as never,
      softDeleteJsKey: 'disabledAt',
      tenantColumn: fakeUserId as never,
      // no touchTimestampColumn / Key
    });
    const result = await f.touchLastUsedAt({ pk: 1, usedAt: new Date() });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });
});
