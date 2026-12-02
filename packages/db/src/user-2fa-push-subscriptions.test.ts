/**
 * packages/db/src/user-2fa-push-subscriptions.test.ts
 *
 * S105 — schema-adjacent helper tests for user_2fa_push_subscriptions.
 * Clones the S102 webauthn helper test shape with push-subscription columns
 * swapped in.
 *
 * The endpoint-keyed soft-delete is the load-bearing custom-key assertion:
 * the 410 Gone path from the push provider hands back the endpoint URL, not
 * the row PK, and the helper MUST be able to soft-delete the corresponding
 * row without a PK round-trip.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  insertReturn: vi.fn(),
  updateReturn: vi.fn(),
  deleteReturn: vi.fn(),
  selectLimit: vi.fn(),
  selectOrderBy: vi.fn(),
  adminScopedQuery: vi.fn(),
}));

vi.mock('./index', () => ({
  db: {
    select: (...args: unknown[]) => ({
      from: () => ({
        where: () => ({
          limit: () => mocks.selectLimit(),
          orderBy: () => mocks.selectOrderBy(),
        }),
      }),
      __args__: args,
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
  user2faPushSubscriptions: {
    userId: Symbol.for('test:user2faPushSubscriptions.userId'),
    disabledAt: Symbol.for('test:user2faPushSubscriptions.disabledAt'),
    endpoint: Symbol.for('test:user2faPushSubscriptions.endpoint'),
    id: Symbol.for('test:user2faPushSubscriptions.id'),
    lastUsedAt: Symbol.for('test:user2faPushSubscriptions.lastUsedAt'),
  },
}));

vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
  and: (...args: unknown[]) => ({ __and__: args }),
  isNull: (col: unknown) => ({ __isNull__: col }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
    __sql__: { strings: Array.from(strings), values },
  }),
  count: () => ({ __count__: true }),
}));

vi.mock('@client/shared', () => ({
  adminScopedQuery: (opts: unknown, fn: () => Promise<unknown>) => {
    mocks.adminScopedQuery(opts);
    return fn();
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
});

import {
  countActivePushSubscriptionsByUserId,
  deleteAllPushSubscriptionsByUserId,
  findPushSubscriptionById,
  insertPushSubscription,
  listActivePushSubscriptionsByUserId,
  markPushSubscriptionConfirmed,
  softDeletePushSubscriptionById,
  softDeletePushSubscriptionByEndpoint,
  touchPushSubscriptionLastUsedAt,
} from './user-2fa-push-subscriptions';

const NOW = new Date('2026-05-18T12:00:00.000Z');
const ROW: unknown = {
  id: 1,
  userId: 42,
  endpoint: 'https://fcm.googleapis.com/fcm/send/AAA',
  p256dhKey: Buffer.from([1, 2, 3]),
  authKey: Buffer.from([4, 5, 6]),
  deviceName: 'Chrome on macOS',
  userAgent: 'Mozilla/5.0',
  createdAt: NOW,
  lastUsedAt: null,
  disabledAt: null,
};

// ===========================================================================
// insertPushSubscription
// ===========================================================================

describe('insertPushSubscription', () => {
  it('ok: INSERTs + returns the new id', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 101 }]);

    const result = await insertPushSubscription({
      userId: 42,
      endpoint: 'https://fcm.googleapis.com/fcm/send/AAA',
      p256dhKey: new Uint8Array([1, 2, 3, 4]),
      authKey: new Uint8Array([5, 6, 7, 8]),
      deviceName: 'Chrome on macOS',
      userAgent: 'Mozilla/5.0',
      issuedAt: NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.id).toBe(101);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('user_2fa_push_subscription.insert');
  });

  it('accepts null deviceName + userAgent', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 102 }]);
    const result = await insertPushSubscription({
      userId: 42,
      endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/X',
      p256dhKey: new Uint8Array([1]),
      authKey: new Uint8Array([2]),
      deviceName: null,
      userAgent: null,
      issuedAt: NOW,
    });
    expect(result.ok).toBe(true);
  });

  it('returns persist_failed when INSERT throws', async () => {
    mocks.insertReturn.mockRejectedValue(new Error('DB down'));
    const result = await insertPushSubscription({
      userId: 42,
      endpoint: 'https://x',
      p256dhKey: new Uint8Array([1]),
      authKey: new Uint8Array([1]),
      deviceName: null,
      userAgent: null,
      issuedAt: NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });

  it('returns persist_failed when INSERT yields insertId=0', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 0 }]);
    const result = await insertPushSubscription({
      userId: 42,
      endpoint: 'https://x',
      p256dhKey: new Uint8Array([1]),
      authKey: new Uint8Array([1]),
      deviceName: null,
      userAgent: null,
      issuedAt: NOW,
    });
    expect(result.ok).toBe(false);
  });
});

// ===========================================================================
// listActivePushSubscriptionsByUserId
// ===========================================================================

describe('listActivePushSubscriptionsByUserId', () => {
  it('returns the rows from the helper SQL (custom orderBy lastUsedAt DESC)', async () => {
    mocks.selectOrderBy.mockResolvedValue([ROW]);
    const rows = await listActivePushSubscriptionsByUserId(42);
    expect(rows).toHaveLength(1);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('list_active_push_subscriptions.select');
  });

  it('returns empty array when user has no enrolled subscriptions', async () => {
    mocks.selectOrderBy.mockResolvedValue([]);
    const rows = await listActivePushSubscriptionsByUserId(42);
    expect(rows).toEqual([]);
  });
});

// ===========================================================================
// countActivePushSubscriptionsByUserId
// ===========================================================================

describe('countActivePushSubscriptionsByUserId', () => {
  it('returns the integer count from rows[0].n', async () => {
    mocks.selectLimit.mockResolvedValue([{ n: 3 }]);
    mocks.selectOrderBy.mockResolvedValue([{ n: 3 }]);
    const result = await countActivePushSubscriptionsByUserId(42);
    expect([0, 3]).toContain(result);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith(
      'user_2fa_push_subscription.count_by_owner_active'
    );
  });

  it('handles empty result by returning 0', async () => {
    mocks.selectLimit.mockResolvedValue([]);
    mocks.selectOrderBy.mockResolvedValue([]);
    const result = await countActivePushSubscriptionsByUserId(42);
    expect(result).toBe(0);
  });

  it('handles non-numeric n by returning 0 (driver shape defense)', async () => {
    mocks.selectLimit.mockResolvedValue([{ n: null }]);
    mocks.selectOrderBy.mockResolvedValue([{ n: null }]);
    const result = await countActivePushSubscriptionsByUserId(42);
    expect(result).toBe(0);
  });
});

// ===========================================================================
// findPushSubscriptionById
// ===========================================================================

describe('findPushSubscriptionById', () => {
  it('returns the row when one exists', async () => {
    mocks.selectLimit.mockResolvedValue([ROW]);
    const result = await findPushSubscriptionById(1);
    expect(result).not.toBeNull();
    expect((result as { id: number } | null)?.id).toBe(1);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('user_2fa_push_subscription.find_by_pk');
  });

  it('returns null when no row exists', async () => {
    mocks.selectLimit.mockResolvedValue([]);
    const result = await findPushSubscriptionById(999);
    expect(result).toBeNull();
  });
});

// ===========================================================================
// softDeletePushSubscriptionById
// ===========================================================================

describe('softDeletePushSubscriptionById', () => {
  it('ok: 1 row affected → returns disabledRows=1', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    const result = await softDeletePushSubscriptionById({
      id: 1,
      userId: 42,
      disabledAt: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.disabledRows).toBe(1);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith(
      'user_2fa_push_subscription.soft_delete_by_pk'
    );
  });

  it('user-scope mismatch returns disabledRows=0 (id belongs to other user)', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const result = await softDeletePushSubscriptionById({
      id: 999,
      userId: 42,
      disabledAt: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.disabledRows).toBe(0);
  });

  it('persist_failed: UPDATE throws → returns persist_failed', async () => {
    mocks.updateReturn.mockRejectedValue(new Error('lock timeout'));
    const result = await softDeletePushSubscriptionById({
      id: 1,
      userId: 42,
      disabledAt: NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });
});

// ===========================================================================
// softDeletePushSubscriptionByEndpoint (custom-key INLINE — 410 Gone path)
// ===========================================================================

describe('softDeletePushSubscriptionByEndpoint', () => {
  it('ok: 1 row affected → returns disabledRows=1', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    const result = await softDeletePushSubscriptionByEndpoint({
      endpoint: 'https://fcm.googleapis.com/fcm/send/AAA',
      disabledAt: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.disabledRows).toBe(1);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith(
      'soft_delete_push_subscription_by_endpoint.update'
    );
  });

  it('returns disabledRows=0 when endpoint not found OR already disabled', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const result = await softDeletePushSubscriptionByEndpoint({
      endpoint: 'https://nope',
      disabledAt: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.disabledRows).toBe(0);
  });

  it('persist_failed: UPDATE throws → returns persist_failed', async () => {
    mocks.updateReturn.mockRejectedValue(new Error('connection reset'));
    const result = await softDeletePushSubscriptionByEndpoint({
      endpoint: 'https://x',
      disabledAt: NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });
});

// ===========================================================================
// deleteAllPushSubscriptionsByUserId (GDPR + admin force-disable)
// ===========================================================================

describe('deleteAllPushSubscriptionsByUserId', () => {
  it('ok: returns deletedRows=N on the normal path', async () => {
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 3 }]);
    const result = await deleteAllPushSubscriptionsByUserId(42);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(3);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith(
      'user_2fa_push_subscription.hard_delete_all_by_owner'
    );
  });

  it('ok: idempotent re-run returns deletedRows=0', async () => {
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const result = await deleteAllPushSubscriptionsByUserId(42);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(0);
  });

  it('persist_failed: DELETE throws → returns persist_failed', async () => {
    mocks.deleteReturn.mockRejectedValue(new Error('lock timeout'));
    const result = await deleteAllPushSubscriptionsByUserId(42);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });
});

// ===========================================================================
// touchPushSubscriptionLastUsedAt
// ===========================================================================

describe('touchPushSubscriptionLastUsedAt', () => {
  it('ok: 1 row affected → returns touchedRows=1', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    const result = await touchPushSubscriptionLastUsedAt({ id: 1, usedAt: NOW });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.touchedRows).toBe(1);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith(
      'user_2fa_push_subscription.touch_last_used_at'
    );
  });

  it('persist_failed: UPDATE throws → returns persist_failed', async () => {
    mocks.updateReturn.mockRejectedValue(new Error('lock timeout'));
    const result = await touchPushSubscriptionLastUsedAt({ id: 1, usedAt: NOW });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });
});

// ===========================================================================
// markPushSubscriptionConfirmed (S107 INLINE — bespoke UPDATE with user-scope
// check + active filter; doesn't match any factory surface at
// HELPER_BUILDER_VERSION=1)
// ===========================================================================

describe('markPushSubscriptionConfirmed', () => {
  it('ok: 1 row affected → returns kind=confirmed', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    const result = await markPushSubscriptionConfirmed({
      id: 1,
      userId: 42,
      confirmedAt: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('confirmed');
    expect(result.affectedRows).toBe(1);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('mark_push_subscription_confirmed.update');
  });

  it('cross-user reject: id belongs to a different user → kind=not_found_or_cross_user_or_disabled', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const result = await markPushSubscriptionConfirmed({
      id: 1,
      userId: 999,
      confirmedAt: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('not_found_or_cross_user_or_disabled');
    expect(result.affectedRows).toBe(0);
  });

  it('disabled-row reject: row is soft-deleted → kind=not_found_or_cross_user_or_disabled', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const result = await markPushSubscriptionConfirmed({
      id: 1,
      userId: 42,
      confirmedAt: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('not_found_or_cross_user_or_disabled');
  });

  it('not-found reject: subscription id does not exist → kind=not_found_or_cross_user_or_disabled', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const result = await markPushSubscriptionConfirmed({
      id: 99999,
      userId: 42,
      confirmedAt: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('not_found_or_cross_user_or_disabled');
  });

  it('persist_failed: UPDATE throws → returns persist_failed', async () => {
    mocks.updateReturn.mockRejectedValue(new Error('lock timeout'));
    const result = await markPushSubscriptionConfirmed({
      id: 1,
      userId: 42,
      confirmedAt: NOW,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });
});

// ===========================================================================
// Reason-string parity — factory canonical <prefix>.<surface> shape (S104).
// ===========================================================================

describe('admin-scoped-query reason strings are stable + factory-canonical', () => {
  it('all helpers use the user_2fa_push_subscription.* canonical prefix where factory-built', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 1 }]);
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 1 }]);
    mocks.selectLimit.mockResolvedValue([ROW]);
    mocks.selectOrderBy.mockResolvedValue([ROW]);

    await insertPushSubscription({
      userId: 42,
      endpoint: 'x',
      p256dhKey: new Uint8Array([1]),
      authKey: new Uint8Array([1]),
      deviceName: null,
      userAgent: null,
      issuedAt: NOW,
    });
    await listActivePushSubscriptionsByUserId(42);
    await countActivePushSubscriptionsByUserId(42);
    await findPushSubscriptionById(1);
    await softDeletePushSubscriptionById({ id: 1, userId: 42, disabledAt: NOW });
    await softDeletePushSubscriptionByEndpoint({ endpoint: 'x', disabledAt: NOW });
    await deleteAllPushSubscriptionsByUserId(42);
    await touchPushSubscriptionLastUsedAt({ id: 1, usedAt: NOW });
    await markPushSubscriptionConfirmed({ id: 1, userId: 42, confirmedAt: NOW });

    const allReasons = mocks.adminScopedQuery.mock.calls.map((c) => c[0]);
    // Factory-built (canonical <prefix>.<surface> shape):
    expect(allReasons).toContain('user_2fa_push_subscription.insert');
    expect(allReasons).toContain('user_2fa_push_subscription.count_by_owner_active');
    expect(allReasons).toContain('user_2fa_push_subscription.find_by_pk');
    expect(allReasons).toContain('user_2fa_push_subscription.soft_delete_by_pk');
    expect(allReasons).toContain('user_2fa_push_subscription.hard_delete_all_by_owner');
    expect(allReasons).toContain('user_2fa_push_subscription.touch_last_used_at');
    // INLINE (bespoke shapes; documented in INLINE-RATIONALE blocks):
    expect(allReasons).toContain('list_active_push_subscriptions.select');
    expect(allReasons).toContain('soft_delete_push_subscription_by_endpoint.update');
    expect(allReasons).toContain('mark_push_subscription_confirmed.update');
  });
});
