/**
 * packages/db/src/account-security-tokens.test.ts
 *
 * S97 — schema-adjacent helper unit tests. Clones the S95
 * email-unsubscribe-tokens.test.ts vi.hoisted + vi.mock pattern for DB
 * abstraction.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  insertReturn: vi.fn(),
  updateReturn: vi.fn(),
  deleteReturn: vi.fn(),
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
    delete: () => ({
      where: () => mocks.deleteReturn(),
    }),
  },
  accountSecurityTokens: Symbol.for('test:accountSecurityTokens'),
}));

vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
  and: (...args: unknown[]) => ({ __and__: args }),
  gt: (col: unknown, val: unknown) => ({ __gt__: [col, val] }),
  isNull: (col: unknown) => ({ __isNull__: col }),
  isNotNull: (col: unknown) => ({ __isNotNull__: col }),
  lt: (col: unknown, val: unknown) => ({ __lt__: [col, val] }),
  ne: (col: unknown, val: unknown) => ({ __ne__: [col, val] }),
}));

vi.mock('@client/shared', () => ({
  adminScopedQuery: (opts: unknown, fn: () => Promise<unknown>) => {
    mocks.adminScopedQuery(opts);
    return fn();
  },
}));

import {
  insertAccountSecurityToken,
  redeemAccountSecurityTokenByHash,
  lookupAccountSecurityTokenStatusByHash,
  deleteExpiredRedeemedTokensOlderThan,
  expireOutstandingAccountSecurityTokensForUser,
} from './account-security-tokens';

const HASH = 'b'.repeat(64);
const ISSUED_AT = new Date('2026-05-16T12:00:00.000Z');
const EXPIRES_AT = new Date('2026-05-16T13:00:00.000Z'); // +1 hour (S97 default)
const REDEEM_NOW = new Date('2026-05-16T12:30:00.000Z');
const FUTURE_EXPIRY = new Date('2026-05-16T13:00:00.000Z');
const PAST_EXPIRY = new Date('2026-05-16T11:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// insertAccountSecurityToken
// ---------------------------------------------------------------------------

describe('insertAccountSecurityToken', () => {
  it('ok: INSERTs the row + returns the new id', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 77 }]);

    const result = await insertAccountSecurityToken({
      hash: HASH,
      userId: 42,
      kind: 'self_service_force_reauth',
      requestSource: 'self_service',
      requestedIp: '203.0.0.0/16',
      issuedAt: ISSUED_AT,
      expiresAt: EXPIRES_AT,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.id).toBe(77);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith('account_security_token.insert');
  });

  it('returns persist_failed when INSERT throws', async () => {
    mocks.insertReturn.mockRejectedValue(new Error('FK violation'));

    const result = await insertAccountSecurityToken({
      hash: HASH,
      userId: 42,
      kind: 'self_service_force_reauth',
      requestSource: 'self_service',
      requestedIp: null,
      issuedAt: ISSUED_AT,
      expiresAt: EXPIRES_AT,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });

  it('returns persist_failed when INSERT yields no id', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 0 }]);

    const result = await insertAccountSecurityToken({
      hash: HASH,
      userId: 42,
      kind: 'self_service_force_reauth',
      requestSource: 'self_service',
      requestedIp: null,
      issuedAt: ISSUED_AT,
      expiresAt: EXPIRES_AT,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
  });

  it('accepts null requestedIp (header absent at request time)', async () => {
    mocks.insertReturn.mockResolvedValue([{ insertId: 7 }]);

    const result = await insertAccountSecurityToken({
      hash: HASH,
      userId: 42,
      kind: 'self_service_force_reauth',
      requestSource: 'self_service',
      requestedIp: null,
      issuedAt: ISSUED_AT,
      expiresAt: EXPIRES_AT,
    });

    expect(result.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// redeemAccountSecurityTokenByHash
// ---------------------------------------------------------------------------

describe('redeemAccountSecurityTokenByHash', () => {
  it('ok: atomic UPDATE wins + returns the redeemed row', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    mocks.selectLimit.mockResolvedValue([
      {
        id: 1,
        tokenHash: HASH,
        userId: 42,
        kind: 'self_service_force_reauth',
        requestSource: 'self_service',
        requestedIp: '203.0.0.0/16',
        issuedAt: ISSUED_AT,
        expiresAt: FUTURE_EXPIRY,
        redeemedAt: REDEEM_NOW,
        redeemedIp: '198.51.0.0/16',
        createdAt: ISSUED_AT,
      },
    ]);

    const result = await redeemAccountSecurityTokenByHash({
      hash: HASH,
      redeemedAt: REDEEM_NOW,
      redeemedIp: '198.51.0.0/16',
    });

    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.token.id).toBe(1);
    expect(result.token.userId).toBe(42);
    expect(result.previousRedeemedAt).toBeNull();
  });

  it('already_redeemed: UPDATE did not affect; row exists with redeemedAt set', async () => {
    const earlier = new Date('2026-05-16T12:15:00.000Z');
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    mocks.selectLimit.mockResolvedValue([
      {
        id: 1,
        tokenHash: HASH,
        userId: 42,
        kind: 'self_service_force_reauth',
        requestSource: 'self_service',
        requestedIp: null,
        issuedAt: ISSUED_AT,
        expiresAt: FUTURE_EXPIRY,
        redeemedAt: earlier,
        redeemedIp: null,
        createdAt: ISSUED_AT,
      },
    ]);

    const result = await redeemAccountSecurityTokenByHash({
      hash: HASH,
      redeemedAt: REDEEM_NOW,
      redeemedIp: null,
    });

    expect(result.kind).toBe('already_redeemed');
    if (result.kind !== 'already_redeemed') return;
    expect(result.previousRedeemedAt).toEqual(earlier);
  });

  it('expired: row exists, unredeemed, but expiresAt in the past', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    mocks.selectLimit.mockResolvedValue([
      {
        id: 1,
        tokenHash: HASH,
        userId: 42,
        kind: 'self_service_force_reauth',
        requestSource: 'self_service',
        requestedIp: null,
        issuedAt: ISSUED_AT,
        expiresAt: PAST_EXPIRY,
        redeemedAt: null,
        redeemedIp: null,
        createdAt: ISSUED_AT,
      },
    ]);

    const result = await redeemAccountSecurityTokenByHash({
      hash: HASH,
      redeemedAt: REDEEM_NOW,
      redeemedIp: null,
    });

    expect(result.kind).toBe('expired');
  });

  it('not_found: SELECT returns no rows', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    mocks.selectLimit.mockResolvedValue([]);

    const result = await redeemAccountSecurityTokenByHash({
      hash: HASH,
      redeemedAt: REDEEM_NOW,
      redeemedIp: null,
    });

    expect(result.kind).toBe('not_found');
  });

  it('persists the redeemedIp via the UPDATE set', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    mocks.selectLimit.mockResolvedValue([
      {
        id: 1,
        tokenHash: HASH,
        userId: 42,
        kind: 'self_service_force_reauth',
        requestSource: 'self_service',
        requestedIp: '203.0.0.0/16',
        issuedAt: ISSUED_AT,
        expiresAt: FUTURE_EXPIRY,
        redeemedAt: REDEEM_NOW,
        redeemedIp: '2001:db8:abcd::/48',
        createdAt: ISSUED_AT,
      },
    ]);

    const result = await redeemAccountSecurityTokenByHash({
      hash: HASH,
      redeemedAt: REDEEM_NOW,
      redeemedIp: '2001:db8:abcd::/48',
    });

    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.token.redeemedIp).toBe('2001:db8:abcd::/48');
  });
});

// ---------------------------------------------------------------------------
// lookupAccountSecurityTokenStatusByHash (read-only — GET-confirm preview)
// ---------------------------------------------------------------------------

describe('lookupAccountSecurityTokenStatusByHash', () => {
  it('valid: row exists, not redeemed, not expired', async () => {
    mocks.selectLimit.mockResolvedValue([
      {
        id: 1,
        tokenHash: HASH,
        userId: 42,
        kind: 'self_service_force_reauth',
        requestSource: 'self_service',
        requestedIp: null,
        issuedAt: ISSUED_AT,
        expiresAt: FUTURE_EXPIRY,
        redeemedAt: null,
        redeemedIp: null,
        createdAt: ISSUED_AT,
      },
    ]);

    const result = await lookupAccountSecurityTokenStatusByHash({ hash: HASH, now: REDEEM_NOW });
    expect(result.status).toBe('valid');
  });

  it('already_redeemed: row exists with redeemedAt set', async () => {
    const earlier = new Date('2026-05-16T12:15:00.000Z');
    mocks.selectLimit.mockResolvedValue([
      {
        id: 1,
        tokenHash: HASH,
        userId: 42,
        kind: 'self_service_force_reauth',
        requestSource: 'self_service',
        requestedIp: null,
        issuedAt: ISSUED_AT,
        expiresAt: FUTURE_EXPIRY,
        redeemedAt: earlier,
        redeemedIp: null,
        createdAt: ISSUED_AT,
      },
    ]);

    const result = await lookupAccountSecurityTokenStatusByHash({ hash: HASH, now: REDEEM_NOW });
    expect(result.status).toBe('already_redeemed');
    if (result.status !== 'already_redeemed') return;
    expect(result.previousRedeemedAt).toEqual(earlier);
  });

  it('expired: row exists, expiresAt in past', async () => {
    mocks.selectLimit.mockResolvedValue([
      {
        id: 1,
        tokenHash: HASH,
        userId: 42,
        kind: 'self_service_force_reauth',
        requestSource: 'self_service',
        requestedIp: null,
        issuedAt: ISSUED_AT,
        expiresAt: PAST_EXPIRY,
        redeemedAt: null,
        redeemedIp: null,
        createdAt: ISSUED_AT,
      },
    ]);

    const result = await lookupAccountSecurityTokenStatusByHash({ hash: HASH, now: REDEEM_NOW });
    expect(result.status).toBe('expired');
  });

  it('not_found: SELECT returns no rows', async () => {
    mocks.selectLimit.mockResolvedValue([]);

    const result = await lookupAccountSecurityTokenStatusByHash({ hash: HASH, now: REDEEM_NOW });
    expect(result.status).toBe('not_found');
  });

  it('does NOT call UPDATE (pure read; email-client-prefetch defense)', async () => {
    mocks.selectLimit.mockResolvedValue([
      {
        id: 1,
        tokenHash: HASH,
        userId: 42,
        kind: 'self_service_force_reauth',
        requestSource: 'self_service',
        requestedIp: null,
        issuedAt: ISSUED_AT,
        expiresAt: FUTURE_EXPIRY,
        redeemedAt: null,
        redeemedIp: null,
        createdAt: ISSUED_AT,
      },
    ]);

    await lookupAccountSecurityTokenStatusByHash({ hash: HASH, now: REDEEM_NOW });
    expect(mocks.updateReturn).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// deleteExpiredRedeemedTokensOlderThan — S100 cleanup-tokens orchestrator
// helper. Pure idempotent batch DELETE.
// ---------------------------------------------------------------------------

describe('deleteExpiredRedeemedTokensOlderThan', () => {
  const CUTOFF = new Date('2026-02-16T00:00:00.000Z'); // 90 days before REDEEM_NOW-ish

  it('ok: returns deletedRows from mysql2 affectedRows header', async () => {
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 7 }]);

    const result = await deleteExpiredRedeemedTokensOlderThan({ cutoff: CUTOFF });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(7);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith(
      'cleanup_tokens.account_security_tokens.delete_expired_redeemed'
    );
  });

  it('idempotent: returns deletedRows=0 when no rows match (re-run on clean table)', async () => {
    mocks.deleteReturn.mockResolvedValue([{ affectedRows: 0 }]);

    const result = await deleteExpiredRedeemedTokensOlderThan({ cutoff: CUTOFF });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(0);
  });

  it('returns persist_failed when DELETE throws', async () => {
    mocks.deleteReturn.mockRejectedValue(new Error('DB unavailable'));

    const result = await deleteExpiredRedeemedTokensOlderThan({ cutoff: CUTOFF });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
    expect(result.error).toBeInstanceOf(Error);
  });

  it('handles missing affectedRows field defensively (driver shape drift)', async () => {
    mocks.deleteReturn.mockResolvedValue([{}]);

    const result = await deleteExpiredRedeemedTokensOlderThan({ cutoff: CUTOFF });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.deletedRows).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// expireOutstandingAccountSecurityTokensForUser — S256 PE-3 outstanding-
// token soft-invalidation (expires_at = now) after a successful password
// reset.
// ---------------------------------------------------------------------------

describe('expireOutstandingAccountSecurityTokensForUser', () => {
  const NOW = new Date('2026-06-12T18:00:00.000Z');

  it('ok: returns expiredCount from the mysql2 affectedRows header', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 2 }]);

    const result = await expireOutstandingAccountSecurityTokensForUser({
      userId: 42,
      kind: 'credentials_password_reset',
      excludeTokenId: 77,
      now: NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.expiredCount).toBe(2);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith(
      'account_security_tokens.expire_outstanding_for_user'
    );
  });

  it('idempotent: returns expiredCount=0 when nothing is outstanding', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);

    const result = await expireOutstandingAccountSecurityTokensForUser({
      userId: 42,
      kind: 'credentials_password_reset',
      excludeTokenId: 77,
      now: NOW,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.expiredCount).toBe(0);
  });

  it('returns persist_failed when the UPDATE throws (never throws itself)', async () => {
    mocks.updateReturn.mockRejectedValue(new Error('DB unavailable'));

    const result = await expireOutstandingAccountSecurityTokensForUser({
      userId: 42,
      kind: 'credentials_password_reset',
      excludeTokenId: 77,
      now: NOW,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('persist_failed');
    expect(result.error).toBeInstanceOf(Error);
  });
});
