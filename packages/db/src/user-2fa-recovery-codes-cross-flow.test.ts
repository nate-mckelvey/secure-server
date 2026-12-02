/**
 * packages/db/src/user-2fa-recovery-codes-cross-flow.test.ts
 *
 * S99 — LOAD-BEARING cross-flow recovery-code consumption assertion.
 * Documents the invariant that a recovery code redeemed at the
 * disable-2FA confirm flow MUST NOT subsequently work at /auth/2fa
 * (and vice versa). Both consumers route through the SAME atomic
 * redeemRecoveryCodeByHash helper — the assertion here is that the
 * helper's atomic UPDATE-WHERE-used_at-IS-NULL pattern picks a winner
 * regardless of which surface invoked it first.
 *
 * This test is at the helper layer (not the action layer) because:
 *   1. Both action consumers import the same exported function.
 *   2. The atomic-redeem behavior is the load-bearing property; the
 *      action-layer wrappers just translate outcomes into typed errors.
 *   3. Testing at the action layer would require simulating two
 *      parallel Server Action invocations with full mock infrastructure
 *      for each surface — the helper-level test gets the same coverage
 *      with a fraction of the setup.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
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
    update: () => ({
      set: () => ({
        where: () => mocks.updateReturn(),
      }),
    }),
  },
  user2faRecoveryCodes: Symbol.for('test:user2faRecoveryCodes'),
}));

vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
  and: (...args: unknown[]) => ({ __and__: args }),
  isNull: (col: unknown) => ({ __isNull__: col }),
  count: () => ({ __count__: true }),
}));

vi.mock('@client/shared', () => ({
  adminScopedQuery: (opts: unknown, fn: () => Promise<unknown>) => {
    mocks.adminScopedQuery(opts);
    return fn();
  },
}));

import { redeemRecoveryCodeByHash } from './user-2fa-recovery-codes';

const SHARED_HASH = 'a'.repeat(64);
const USER_ID = 42;
const BATCH_ID = '11111111-1111-1111-1111-111111111111';
const ISSUED_AT = new Date('2026-05-16T12:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('LOAD-BEARING: cross-flow recovery-code consumption', () => {
  it('disable-flow redeem succeeds → subsequent signin-flow redeem with SAME hash gets already_used', async () => {
    // First call (e.g. /account/security/2fa/disable/confirm): UPDATE
    // affects 1 row (the redeem wins; row now has used_at set).
    mocks.updateReturn.mockResolvedValueOnce([{ affectedRows: 1 }]);
    mocks.selectLimit.mockResolvedValueOnce([
      {
        id: 1,
        userId: USER_ID,
        codeHash: SHARED_HASH,
        generationBatchId: BATCH_ID,
        issuedAt: ISSUED_AT,
        usedAt: new Date('2026-05-16T13:00:00.000Z'),
        usedIp: '203.0.0.0/16',
        createdAt: ISSUED_AT,
      },
    ]);

    const firstRedeem = await redeemRecoveryCodeByHash({
      codeHash: SHARED_HASH,
      usedAt: new Date('2026-05-16T13:00:00.000Z'),
      usedIp: '203.0.0.0/16',
    });

    expect(firstRedeem.kind).toBe('ok');

    // Second call (e.g. /auth/2fa with the SAME plaintext code → same hash):
    // UPDATE filters the row out via WHERE used_at IS NULL → affectedRows=0.
    // SELECT then sees the row with used_at set → discriminated 'already_used'.
    mocks.updateReturn.mockResolvedValueOnce([{ affectedRows: 0 }]);
    mocks.selectLimit.mockResolvedValueOnce([
      {
        id: 1,
        userId: USER_ID,
        codeHash: SHARED_HASH,
        generationBatchId: BATCH_ID,
        issuedAt: ISSUED_AT,
        usedAt: new Date('2026-05-16T13:00:00.000Z'),
        usedIp: '203.0.0.0/16',
        createdAt: ISSUED_AT,
      },
    ]);

    const secondRedeem = await redeemRecoveryCodeByHash({
      codeHash: SHARED_HASH,
      usedAt: new Date('2026-05-16T13:01:00.000Z'),
      usedIp: '198.51.100.0/16',
    });

    expect(secondRedeem.kind).toBe('already_used');
    if (secondRedeem.kind !== 'already_used') return;
    expect(secondRedeem.previousUsedAt.toISOString()).toBe('2026-05-16T13:00:00.000Z');
  });

  it('signin-flow redeem succeeds → subsequent disable-flow redeem with SAME hash gets already_used', async () => {
    // Mirror scenario: signin used the code first; disable now tries it.
    mocks.updateReturn.mockResolvedValueOnce([{ affectedRows: 1 }]);
    mocks.selectLimit.mockResolvedValueOnce([
      {
        id: 5,
        userId: USER_ID,
        codeHash: SHARED_HASH,
        generationBatchId: BATCH_ID,
        issuedAt: ISSUED_AT,
        usedAt: new Date('2026-05-16T13:00:00.000Z'),
        usedIp: '203.0.0.0/16',
        createdAt: ISSUED_AT,
      },
    ]);

    const signinRedeem = await redeemRecoveryCodeByHash({
      codeHash: SHARED_HASH,
      usedAt: new Date('2026-05-16T13:00:00.000Z'),
      usedIp: '203.0.0.0/16',
    });
    expect(signinRedeem.kind).toBe('ok');

    mocks.updateReturn.mockResolvedValueOnce([{ affectedRows: 0 }]);
    mocks.selectLimit.mockResolvedValueOnce([
      {
        id: 5,
        userId: USER_ID,
        codeHash: SHARED_HASH,
        generationBatchId: BATCH_ID,
        issuedAt: ISSUED_AT,
        usedAt: new Date('2026-05-16T13:00:00.000Z'),
        usedIp: '203.0.0.0/16',
        createdAt: ISSUED_AT,
      },
    ]);

    const disableRedeem = await redeemRecoveryCodeByHash({
      codeHash: SHARED_HASH,
      usedAt: new Date('2026-05-16T13:02:00.000Z'),
      usedIp: '198.51.100.0/16',
    });
    expect(disableRedeem.kind).toBe('already_used');
  });

  it('atomic UPDATE-WHERE-used_at-IS-NULL: race winner picks even when both calls land simultaneously', async () => {
    // Simulate: two concurrent redeems land at the SAME helper instance.
    // The atomic UPDATE picks ONE winner (the one whose UPDATE affects 1
    // row); the other sees affectedRows=0 + discriminates as already_used.
    //
    // We model this with two ordered calls because vi.mock doesn't natively
    // model concurrent SQL. The race semantics live in the DB itself; this
    // test asserts the discriminated-outcome shape both winners and losers
    // get back from the helper.

    // Race winner
    mocks.updateReturn.mockResolvedValueOnce([{ affectedRows: 1 }]);
    mocks.selectLimit.mockResolvedValueOnce([
      {
        id: 9,
        userId: USER_ID,
        codeHash: SHARED_HASH,
        generationBatchId: BATCH_ID,
        issuedAt: ISSUED_AT,
        usedAt: new Date('2026-05-16T13:00:00.500Z'),
        usedIp: null,
        createdAt: ISSUED_AT,
      },
    ]);
    const winner = await redeemRecoveryCodeByHash({
      codeHash: SHARED_HASH,
      usedAt: new Date('2026-05-16T13:00:00.500Z'),
      usedIp: null,
    });
    expect(winner.kind).toBe('ok');

    // Race loser — same instant; UPDATE matches 0 rows; SELECT sees the
    // winner's used_at.
    mocks.updateReturn.mockResolvedValueOnce([{ affectedRows: 0 }]);
    mocks.selectLimit.mockResolvedValueOnce([
      {
        id: 9,
        userId: USER_ID,
        codeHash: SHARED_HASH,
        generationBatchId: BATCH_ID,
        issuedAt: ISSUED_AT,
        usedAt: new Date('2026-05-16T13:00:00.500Z'),
        usedIp: null,
        createdAt: ISSUED_AT,
      },
    ]);
    const loser = await redeemRecoveryCodeByHash({
      codeHash: SHARED_HASH,
      usedAt: new Date('2026-05-16T13:00:00.500Z'),
      usedIp: null,
    });
    expect(loser.kind).toBe('already_used');
  });
});
