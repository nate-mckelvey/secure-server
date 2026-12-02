/**
 * packages/db/src/user-trusted-devices.test.ts
 *
 * S103 — Tests for the user_trusted_devices schema-adjacent helper.
 * Covers the factory-built surfaces (via the inline trustedDevices wrapper
 * functions) AND the inline custom-key lookups (findActiveByTokenHash +
 * touchByTokenHash). Driver-shape defensive coercion + cross-flow with
 * the active-row predicate (disabled_at IS NULL AND expires_at > NOW())
 * are the load-bearing assertions.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  insertReturn: vi.fn(),
  updateReturn: vi.fn(),
  deleteReturn: vi.fn(),
  selectLimit: vi.fn(),
  selectOrderBy: vi.fn(),
  selectWhere: vi.fn(),
  adminScopedQuery: vi.fn(),
}));

function makeWhereTerminal(
  getValue: () => unknown,
  limit?: () => unknown,
  orderBy?: () => unknown
) {
  const v = getValue();
  const promise = Promise.resolve(v === undefined ? [] : v);
  return Object.assign(promise, {
    limit: limit ?? (() => Promise.resolve([])),
    orderBy: orderBy ?? (() => Promise.resolve([])),
  });
}

vi.mock('./index', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () =>
          makeWhereTerminal(
            () => mocks.selectWhere(),
            () => mocks.selectLimit(),
            () => mocks.selectOrderBy()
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
  userTrustedDevices: {
    id: Symbol.for('test:userTrustedDevices.id'),
    userId: Symbol.for('test:userTrustedDevices.userId'),
    tokenHash: Symbol.for('test:userTrustedDevices.tokenHash'),
    disabledAt: Symbol.for('test:userTrustedDevices.disabledAt'),
    lastUsedAt: Symbol.for('test:userTrustedDevices.lastUsedAt'),
    expiresAt: Symbol.for('test:userTrustedDevices.expiresAt'),
  },
}));

vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
  and: (...args: unknown[]) => ({ __and__: args }),
  gt: (col: unknown, val: unknown) => ({ __gt__: [col, val] }),
  isNull: (col: unknown) => ({ __isNull__: col }),
  count: () => ({ __count__: true }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
    __sql__: { strings: Array.from(strings), values },
  }),
}));

vi.mock('@client/shared', () => ({
  adminScopedQuery: (reason: unknown, fn: () => Promise<unknown>) => {
    mocks.adminScopedQuery(reason);
    return fn();
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  // Freeze the wall clock to the suite's anchor NOW so the relative fixture
  // dates (TWENTY_NINE_DAYS_LATER = active, ONE_DAY_AGO = expired) classify
  // deterministically. `findActiveTrustedDeviceByTokenHash` compares
  // `expires_at` against the live clock in JS; without this the "ok: returns
  // active row" case became a date time-bomb that started failing once real
  // time passed 2026-06-16T12:00:00Z. Only Date is faked (timers stay real so
  // the mocked-DB awaits resolve normally).
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

import {
  countActiveTrustedDevicesByUserId,
  deleteAllTrustedDevicesByUserId,
  findActiveTrustedDeviceByTokenHash,
  findTrustedDeviceById,
  insertTrustedDevice,
  listActiveTrustedDevicesByUserId,
  softDeleteTrustedDeviceById,
  touchTrustedDeviceLastUsedAtByTokenHash,
} from './user-trusted-devices';

const NOW = new Date('2026-05-18T12:00:00.000Z');
const TWENTY_NINE_DAYS_LATER = new Date('2026-06-16T12:00:00.000Z');
const ONE_DAY_AGO = new Date('2026-05-17T12:00:00.000Z');

const ACTIVE_ROW = {
  id: 1,
  userId: 42,
  tokenHash: 'sha256hex',
  deviceName: 'Work laptop',
  userAgentLabel: 'Chrome on macOS',
  truncatedIp: '203.0.113.0/16',
  trustedAt: NOW,
  lastUsedAt: null,
  expiresAt: TWENTY_NINE_DAYS_LATER,
  disabledAt: null,
};

describe('insertTrustedDevice (factory.insertOne)', () => {
  it('ok: INSERTs + returns the new id', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 101 }]);
    const result = await insertTrustedDevice({
      userId: 42,
      tokenHash: 'sha256hex',
      deviceName: 'Work laptop',
      userAgentLabel: 'Chrome on macOS',
      truncatedIp: '203.0.113.0/16',
      trustedAt: NOW,
      expiresAt: TWENTY_NINE_DAYS_LATER,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.id).toBe(101);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('user_trusted_device.insert');
  });

  it('persist_failed when INSERT throws', async () => {
    mocks.insertReturn.mockRejectedValue(new Error('lock timeout'));
    const result = await insertTrustedDevice({
      userId: 42,
      tokenHash: 'sha256hex',
      deviceName: 'X',
      userAgentLabel: 'Y',
      truncatedIp: null,
      trustedAt: NOW,
      expiresAt: TWENTY_NINE_DAYS_LATER,
    });
    expect(result.ok).toBe(false);
  });

  it('persist_failed when insertId=0 (driver-shape defense)', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 0 }]);
    const result = await insertTrustedDevice({
      userId: 42,
      tokenHash: 'sha256hex',
      deviceName: 'X',
      userAgentLabel: 'Y',
      truncatedIp: null,
      trustedAt: NOW,
      expiresAt: TWENTY_NINE_DAYS_LATER,
    });
    expect(result.ok).toBe(false);
  });

  it('accepts null truncatedIp without throwing', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 1 }]);
    const result = await insertTrustedDevice({
      userId: 42,
      tokenHash: 'sha256hex',
      deviceName: 'X',
      userAgentLabel: 'Y',
      truncatedIp: null,
      trustedAt: NOW,
      expiresAt: TWENTY_NINE_DAYS_LATER,
    });
    expect(result.ok).toBe(true);
  });
});

describe('listActiveTrustedDevicesByUserId', () => {
  it('returns rows ordered DESC (helper SQL handles ordering)', async () => {
    mocks.selectOrderBy.mockResolvedValue([ACTIVE_ROW]);
    const rows = await listActiveTrustedDevicesByUserId(42);
    expect(rows).toHaveLength(1);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('list_active_trusted_devices.select');
  });

  it('returns empty array when user has no active trusted devices', async () => {
    mocks.selectOrderBy.mockResolvedValue([]);
    const rows = await listActiveTrustedDevicesByUserId(42);
    expect(rows).toEqual([]);
  });
});

describe('countActiveTrustedDevicesByUserId', () => {
  it('returns the integer count from rows[0].n', async () => {
    mocks.selectWhere.mockResolvedValue([{ n: 3 }]);
    const result = await countActiveTrustedDevicesByUserId(42);
    expect(result).toBe(3);
  });

  it('returns 0 when empty', async () => {
    mocks.selectWhere.mockResolvedValue([]);
    const result = await countActiveTrustedDevicesByUserId(42);
    expect(result).toBe(0);
  });

  it('returns 0 when n is non-numeric (driver-shape defense)', async () => {
    mocks.selectWhere.mockResolvedValue([{ n: null }]);
    const result = await countActiveTrustedDevicesByUserId(42);
    expect(result).toBe(0);
  });
});

describe('findTrustedDeviceById (factory.findByPK)', () => {
  it('returns the row when found', async () => {
    mocks.selectLimit.mockResolvedValue([ACTIVE_ROW]);
    const row = await findTrustedDeviceById(1);
    expect(row).toEqual(ACTIVE_ROW);
  });

  it('returns null when not found', async () => {
    mocks.selectLimit.mockResolvedValue([]);
    const row = await findTrustedDeviceById(999);
    expect(row).toBeNull();
  });
});

describe('findActiveTrustedDeviceByTokenHash (custom-key inline)', () => {
  it('ok: returns active row', async () => {
    mocks.selectLimit.mockResolvedValue([ACTIVE_ROW]);
    const result = await findActiveTrustedDeviceByTokenHash('sha256hex');
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.device.tokenHash).toBe('sha256hex');
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('find_active_trusted_device.select');
  });

  it('soft_deleted: returns when row has non-null disabledAt', async () => {
    mocks.selectLimit.mockResolvedValue([{ ...ACTIVE_ROW, disabledAt: ONE_DAY_AGO }]);
    const result = await findActiveTrustedDeviceByTokenHash('sha256hex');
    expect(result.kind).toBe('soft_deleted');
  });

  it('expired: returns when row expires_at <= now (replay defense)', async () => {
    mocks.selectLimit.mockResolvedValue([{ ...ACTIVE_ROW, expiresAt: ONE_DAY_AGO }]);
    const result = await findActiveTrustedDeviceByTokenHash('sha256hex');
    expect(result.kind).toBe('expired');
  });

  it('not_found: returns when SELECT is empty', async () => {
    mocks.selectLimit.mockResolvedValue([]);
    const result = await findActiveTrustedDeviceByTokenHash('nope');
    expect(result.kind).toBe('not_found');
  });
});

describe('touchTrustedDeviceLastUsedAtByTokenHash (custom-key inline)', () => {
  it('ok: touchedRows=1 on the normal path', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    const result = await touchTrustedDeviceLastUsedAtByTokenHash('sha256hex', NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.touchedRows).toBe(1);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('touch_trusted_device_last_used_at.update');
  });

  it('persist_failed when UPDATE throws', async () => {
    mocks.updateReturn.mockRejectedValue(new Error('lock'));
    const result = await touchTrustedDeviceLastUsedAtByTokenHash('sha256hex', NOW);
    expect(result.ok).toBe(false);
  });

  it('touchedRows=0 on disabled or unknown hash (driver-shape defense)', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const result = await touchTrustedDeviceLastUsedAtByTokenHash('sha256hex', NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.touchedRows).toBe(0);
  });
});

describe('softDeleteTrustedDeviceById (factory.softDeleteByPK)', () => {
  it('ok: 1 row affected', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    const result = await softDeleteTrustedDeviceById({
      id: 1,
      userId: 42,
      disabledAt: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.disabledRows).toBe(1);
  });

  it('user-scope mismatch returns disabledRows=0', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const result = await softDeleteTrustedDeviceById({
      id: 999,
      userId: 42,
      disabledAt: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.disabledRows).toBe(0);
  });

  it('persist_failed when UPDATE throws', async () => {
    mocks.updateReturn.mockRejectedValue(new Error('lock'));
    const result = await softDeleteTrustedDeviceById({
      id: 1,
      userId: 42,
      disabledAt: NOW,
    });
    expect(result.ok).toBe(false);
  });
});

describe('deleteAllTrustedDevicesByUserId (factory.hardDeleteAllByOwner)', () => {
  it('ok: returns deletedRows=N', async () => {
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 3 }]);
    const result = await deleteAllTrustedDevicesByUserId(42);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(3);
  });

  it('ok: idempotent (re-run returns 0)', async () => {
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const result = await deleteAllTrustedDevicesByUserId(42);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(0);
  });

  it('persist_failed when DELETE throws', async () => {
    mocks.deleteReturn.mockRejectedValue(new Error('fk'));
    const result = await deleteAllTrustedDevicesByUserId(42);
    expect(result.ok).toBe(false);
  });
});

describe('admin-scoped-query reasons are stable strings', () => {
  it('uses canonical reason strings across all helpers', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 1 }]);
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 1 }]);
    mocks.selectLimit.mockResolvedValue([]);
    mocks.selectOrderBy.mockResolvedValue([]);
    mocks.selectWhere.mockResolvedValue([]);

    await insertTrustedDevice({
      userId: 1,
      tokenHash: 'a',
      deviceName: 'X',
      userAgentLabel: 'Y',
      truncatedIp: null,
      trustedAt: NOW,
      expiresAt: TWENTY_NINE_DAYS_LATER,
    });
    await listActiveTrustedDevicesByUserId(1);
    await countActiveTrustedDevicesByUserId(1);
    await findTrustedDeviceById(1);
    await findActiveTrustedDeviceByTokenHash('a');
    await touchTrustedDeviceLastUsedAtByTokenHash('a', NOW);
    await softDeleteTrustedDeviceById({ id: 1, userId: 1, disabledAt: NOW });
    await deleteAllTrustedDevicesByUserId(1);

    const reasons = mocks.adminScopedQuery.mock.calls.map((c) => c[0]);
    expect(reasons).toEqual([
      'user_trusted_device.insert',
      'list_active_trusted_devices.select',
      'count_active_trusted_devices.select',
      'user_trusted_device.find_by_pk',
      'find_active_trusted_device.select',
      'touch_trusted_device_last_used_at.update',
      'user_trusted_device.soft_delete_by_pk',
      'user_trusted_device.hard_delete_all_by_owner',
    ]);
  });
});
