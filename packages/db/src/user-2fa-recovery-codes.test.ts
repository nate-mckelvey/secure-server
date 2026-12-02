/**
 * packages/db/src/user-2fa-recovery-codes.test.ts
 *
 * S98 — schema-adjacent helper tests for the recovery-code lifecycle.
 * Clones the S97 account-security-tokens.test.ts vi.hoisted + vi.mock
 * shape with the additional `delete` + `count` mock surface.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  insertReturn: vi.fn(),
  updateReturn: vi.fn(),
  deleteReturn: vi.fn(),
  selectLimit: vi.fn(),
  selectNoLimit: vi.fn(),
  adminScopedQuery: vi.fn(),
}));

vi.mock('./index', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (..._args: unknown[]) => {
          // Two SELECT shapes: redeem-discriminate (.limit(1)) + count
          // (no .limit chain — drizzle returns rows directly from
          // `select({n: count()}).from(...).where(...)`).
          //
          // We return an object that BOTH supports .limit(1) (redeem)
          // AND is itself awaitable as the count result.
          //
          // The hack: we return a Promise that doubles as a chain target.
          // For count: just await — picks up mocks.selectNoLimit.
          // For redeem: .limit(1) returns mocks.selectLimit.
          const handle = {
            limit: () => mocks.selectLimit(),
            then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
              mocks.selectNoLimit().then(resolve, reject),
          };
          return handle;
        },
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
  user2faRecoveryCodes: Symbol.for('test:user2faRecoveryCodes'),
}));

vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
  and: (...args: unknown[]) => ({ __and__: args }),
  isNull: (col: unknown) => ({ __isNull__: col }),
  isNotNull: (col: unknown) => ({ __isNotNull__: col }),
  lt: (col: unknown, val: unknown) => ({ __lt__: [col, val] }),
  count: () => ({ __count__: true }),
}));

vi.mock('@client/shared', () => ({
  adminScopedQuery: (opts: unknown, fn: () => Promise<unknown>) => {
    mocks.adminScopedQuery(opts);
    return fn();
  },
}));

import {
  insertRecoveryCodeBatch,
  redeemRecoveryCodeByHash,
  countUnusedRecoveryCodesByUserId,
  deleteUnusedRecoveryCodesByUserId,
  deleteAllRecoveryCodesByUserId,
  deleteOldUsedRecoveryCodesOlderThan,
} from './user-2fa-recovery-codes';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const BATCH_ID = '11111111-1111-1111-1111-111111111111';
const ISSUED_AT = new Date('2026-05-16T12:00:00.000Z');
const USED_AT = new Date('2026-05-16T13:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('insertRecoveryCodeBatch', () => {
  it('ok: INSERTs all entries + returns insertedRows', async () => {
    mocks.insertReturn.mockResolvedValue([{ affectedRows: 10 }]);

    const entries = Array.from({ length: 10 }, (_, i) => ({
      codeHash: i.toString().repeat(64).slice(0, 64),
    }));

    const result = await insertRecoveryCodeBatch({
      userId: 42,
      generationBatchId: BATCH_ID,
      issuedAt: ISSUED_AT,
      entries,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.insertedRows).toBe(10);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('insert_recovery_code_batch.insert');
  });

  it('returns persist_failed on empty entries', async () => {
    const result = await insertRecoveryCodeBatch({
      userId: 42,
      generationBatchId: BATCH_ID,
      issuedAt: ISSUED_AT,
      entries: [],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });

  it('returns persist_failed when INSERT throws (e.g. UNIQUE violation)', async () => {
    mocks.insertReturn.mockRejectedValue(new Error('ER_DUP_ENTRY'));
    const result = await insertRecoveryCodeBatch({
      userId: 42,
      generationBatchId: BATCH_ID,
      issuedAt: ISSUED_AT,
      entries: [{ codeHash: HASH_A }],
    });
    expect(result.ok).toBe(false);
  });
});

describe('redeemRecoveryCodeByHash', () => {
  it('ok: atomic UPDATE wins + returns the redeemed row', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    mocks.selectLimit.mockResolvedValue([
      {
        id: 1,
        userId: 42,
        codeHash: HASH_A,
        generationBatchId: BATCH_ID,
        issuedAt: ISSUED_AT,
        usedAt: USED_AT,
        usedIp: '203.0.0.0/16',
        createdAt: ISSUED_AT,
      },
    ]);

    const result = await redeemRecoveryCodeByHash({
      codeHash: HASH_A,
      usedAt: USED_AT,
      usedIp: '203.0.0.0/16',
    });

    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.code.id).toBe(1);
  });

  it('already_used: UPDATE did not affect; row has usedAt set', async () => {
    const earlier = new Date('2026-05-16T12:30:00.000Z');
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    mocks.selectLimit.mockResolvedValue([
      {
        id: 1,
        userId: 42,
        codeHash: HASH_A,
        generationBatchId: BATCH_ID,
        issuedAt: ISSUED_AT,
        usedAt: earlier,
        usedIp: null,
        createdAt: ISSUED_AT,
      },
    ]);

    const result = await redeemRecoveryCodeByHash({
      codeHash: HASH_A,
      usedAt: USED_AT,
      usedIp: null,
    });

    expect(result.kind).toBe('already_used');
    if (result.kind !== 'already_used') return;
    expect(result.previousUsedAt).toEqual(earlier);
  });

  it('not_found: SELECT returns no rows', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    mocks.selectLimit.mockResolvedValue([]);

    const result = await redeemRecoveryCodeByHash({
      codeHash: HASH_B,
      usedAt: USED_AT,
      usedIp: null,
    });
    expect(result.kind).toBe('not_found');
  });
});

describe('countUnusedRecoveryCodesByUserId', () => {
  it('returns the count from the SELECT', async () => {
    mocks.selectNoLimit.mockResolvedValue([{ n: 7 }]);
    const n = await countUnusedRecoveryCodesByUserId(42);
    expect(n).toBe(7);
  });

  it('returns 0 when SELECT returns no rows', async () => {
    mocks.selectNoLimit.mockResolvedValue([]);
    const n = await countUnusedRecoveryCodesByUserId(42);
    expect(n).toBe(0);
  });

  it('returns 0 when count is missing on the row', async () => {
    mocks.selectNoLimit.mockResolvedValue([{ foo: 1 }]);
    const n = await countUnusedRecoveryCodesByUserId(42);
    expect(n).toBe(0);
  });
});

describe('deleteUnusedRecoveryCodesByUserId', () => {
  it('ok: returns deletedRows count', async () => {
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 7 }]);
    const result = await deleteUnusedRecoveryCodesByUserId(42);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(7);
  });

  it('ok with 0 when no rows match', async () => {
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const result = await deleteUnusedRecoveryCodesByUserId(42);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(0);
  });

  it('persist_failed when DELETE throws', async () => {
    mocks.deleteReturn.mockRejectedValue(new Error('lock'));
    const result = await deleteUnusedRecoveryCodesByUserId(42);
    expect(result.ok).toBe(false);
  });
});

describe('deleteAllRecoveryCodesByUserId (S99 — GDPR cascade)', () => {
  it('ok: returns deletedRows count including used + unused rows', async () => {
    // 10 unused + 5 used = 15 affected
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 15 }]);
    const result = await deleteAllRecoveryCodesByUserId(42);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(15);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('delete_all_recovery_codes.delete');
  });

  it('idempotent: returns deletedRows=0 on second invocation (already-erased user)', async () => {
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const result = await deleteAllRecoveryCodesByUserId(42);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(0);
  });

  it('persist_failed when DELETE throws', async () => {
    mocks.deleteReturn.mockRejectedValue(new Error('lock'));
    const result = await deleteAllRecoveryCodesByUserId(42);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });
});

// ---------------------------------------------------------------------------
// deleteOldUsedRecoveryCodesOlderThan — S100 cleanup-tokens helper. Pure
// idempotent batch DELETE for USED rows past 365d retention.
// ---------------------------------------------------------------------------

describe('deleteOldUsedRecoveryCodesOlderThan', () => {
  const CUTOFF = new Date('2025-05-17T00:00:00.000Z'); // ~365d before now

  it('ok: returns deletedRows from mysql2 affectedRows header', async () => {
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 4 }]);

    const result = await deleteOldUsedRecoveryCodesOlderThan({ cutoff: CUTOFF });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(4);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith(
      'cleanup_tokens.user_2fa_recovery_codes.delete_old_used'
    );
  });

  it('idempotent: returns deletedRows=0 when no rows match (re-run on clean table)', async () => {
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 0 }]);

    const result = await deleteOldUsedRecoveryCodesOlderThan({ cutoff: CUTOFF });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(0);
  });

  it('returns persist_failed when DELETE throws', async () => {
    mocks.deleteReturn.mockRejectedValue(new Error('DB unavailable'));

    const result = await deleteOldUsedRecoveryCodesOlderThan({ cutoff: CUTOFF });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });
});
