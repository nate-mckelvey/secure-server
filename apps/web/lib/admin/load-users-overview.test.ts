/**
 * apps/web/lib/admin/load-users-overview.test.ts
 *
 * S84 — coverage for `loadUsersOverview` with mocked drizzle chain.
 * Clones S81 test structure verbatim.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { resolveAdminPeriod, USERS_PAGE_SIZE_DEFAULT } from './load-users-overview';
import type { User } from '@client/db';

const dbChainCalls: Array<{
  table: string;
  where?: unknown;
  groupBy?: unknown;
  orderBy?: unknown;
  limit?: number;
  offset?: number;
}> = [];

let nextResults: Array<unknown[]> = [];

function nextResult(): unknown[] {
  const r = nextResults.shift();
  if (r === undefined) {
    throw new Error('test setup: ran out of mocked db results');
  }
  return r;
}

function makeChain(tableName: string) {
  const call: (typeof dbChainCalls)[number] = { table: tableName };
  dbChainCalls.push(call);
  const chain: {
    from: (t: unknown) => typeof chain;
    where: (w: unknown) => typeof chain;
    groupBy: (g: unknown) => typeof chain;
    orderBy: (...o: unknown[]) => typeof chain;
    limit: (n: number) => typeof chain;
    offset: (n: number) => typeof chain;
    then: (resolve: (rows: unknown[]) => void) => void;
  } = {
    from: () => chain,
    where: (w: unknown) => {
      call.where = w;
      return chain;
    },
    groupBy: (g: unknown) => {
      call.groupBy = g;
      return chain;
    },
    orderBy: (...o: unknown[]) => {
      call.orderBy = o;
      return chain;
    },
    limit: (n: number) => {
      call.limit = n;
      return chain;
    },
    offset: (n: number) => {
      call.offset = n;
      return chain;
    },
    then: (resolve: (rows: unknown[]) => void) => resolve(nextResult()),
  };
  return chain;
}

import type * as DbModule from '@client/db';
import type * as SharedModule from '@client/shared';

vi.mock('@client/db', async (importOriginal) => {
  const actual = await importOriginal<typeof DbModule>();
  return {
    ...actual,
    db: {
      select: (_shape?: unknown) => ({
        from: (table: unknown) => {
          const tableName =
            (table as { _?: { name?: string } })?._?.name ??
            (table as { tableName?: string })?.tableName ??
            'unknown';
          return makeChain(String(tableName));
        },
      }),
    },
  };
});

vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedModule>();
  return {
    ...actual,
    adminScopedQuery: async (_reason: unknown, fn: () => Promise<unknown>) => fn(),
  };
});

import { loadUsersOverview } from './load-users-overview';

const NOW = new Date('2026-05-15T12:00:00.000Z');

beforeEach(() => {
  dbChainCalls.length = 0;
  nextResults = [];
});

describe('loadUsersOverview', () => {
  it('returns empty-shaped result for a period with no users', async () => {
    nextResults = [
      [{ totalUsers: 0, emailVerifiedCount: 0, softDeletedCount: 0 }],
      [],
      [{ rowCount: 0 }],
      [],
    ];

    const result = await loadUsersOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: USERS_PAGE_SIZE_DEFAULT,
    });

    expect(result.totalCount).toBe(0);
    expect(result.rows).toEqual([]);
    expect(result.kpis.totalUsers).toBe(0);
    expect(result.kpis.emailVerifiedCount).toBe(0);
    expect(result.kpis.softDeletedCount).toBe(0);
    expect(result.kpis.byRole.founder).toBe(0);
    expect(result.kpis.byRole.client_user).toBe(0);
  });

  it('aggregates KPIs (totals + by-role)', async () => {
    nextResults = [
      [{ totalUsers: 12, emailVerifiedCount: 10, softDeletedCount: 1 }],
      [
        { role: 'founder', rowCount: 1 },
        { role: 'operator', rowCount: 2 },
        { role: 'client_user', rowCount: 9 },
      ],
      [{ rowCount: 12 }],
      [],
    ];

    const result = await loadUsersOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: USERS_PAGE_SIZE_DEFAULT,
    });

    expect(result.kpis.totalUsers).toBe(12);
    expect(result.kpis.emailVerifiedCount).toBe(10);
    expect(result.kpis.softDeletedCount).toBe(1);
    expect(result.kpis.byRole.founder).toBe(1);
    expect(result.kpis.byRole.operator).toBe(2);
    expect(result.kpis.byRole.client_user).toBe(9);
    expect(result.kpis.byRole.admin).toBe(0);
  });

  it('hydrates page rows with chat_sessions count + agent_invocations count', async () => {
    const user1 = makeUser({ id: 1, email: 'a@example.com' });
    const user2 = makeUser({ id: 2, email: 'b@example.com' });

    nextResults = [
      [{ totalUsers: 2, emailVerifiedCount: 2, softDeletedCount: 0 }],
      [{ role: 'client_user', rowCount: 2 }],
      [{ rowCount: 2 }],
      [user1, user2],
      [
        { ownerUserId: 1, rowCount: 5 },
        { ownerUserId: 2, rowCount: 1 },
      ],
      [{ userId: 1, rowCount: 7 }],
    ];

    const result = await loadUsersOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: USERS_PAGE_SIZE_DEFAULT,
    });

    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.chatSessionsCount).toBe(5);
    expect(result.rows[0]?.agentInvocationsCount).toBe(7);
    expect(result.rows[1]?.chatSessionsCount).toBe(1);
    expect(result.rows[1]?.agentInvocationsCount).toBe(0);
  });

  it('falls back to 0 counts when hydration row is missing', async () => {
    const user = makeUser({ id: 999, email: 'lonely@example.com' });

    nextResults = [
      [{ totalUsers: 1, emailVerifiedCount: 0, softDeletedCount: 0 }],
      [{ role: 'client_user', rowCount: 1 }],
      [{ rowCount: 1 }],
      [user],
      [],
      [],
    ];

    const result = await loadUsersOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: USERS_PAGE_SIZE_DEFAULT,
    });

    expect(result.rows[0]?.chatSessionsCount).toBe(0);
    expect(result.rows[0]?.agentInvocationsCount).toBe(0);
  });

  it('respects pagination — page 2 issues offset = pageSize', async () => {
    nextResults = [
      [{ totalUsers: 250, emailVerifiedCount: 200, softDeletedCount: 5 }],
      [{ role: 'client_user', rowCount: 250 }],
      [{ rowCount: 250 }],
      [],
    ];

    await loadUsersOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 2,
      pageSize: 100,
    });

    // 4th chain is loadPageRows; assert LIMIT + OFFSET.
    const pageCall = dbChainCalls[3];
    expect(pageCall?.limit).toBe(100);
    expect(pageCall?.offset).toBe(100);
  });

  it('skipKpis: true returns zeroed KPIs without issuing KPI queries', async () => {
    nextResults = [[{ rowCount: 0 }], []];

    const result = await loadUsersOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: USERS_PAGE_SIZE_DEFAULT,
      skipKpis: true,
    });

    expect(result.kpis.totalUsers).toBe(0);
    expect(result.kpis.byRole.founder).toBe(0);
    expect(dbChainCalls).toHaveLength(2);
  });

  it('includeAllRows: true issues LIMIT EXPORT_MAX_ROWS+1 without OFFSET', async () => {
    nextResults = [[{ rowCount: 5 }], []];

    await loadUsersOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: USERS_PAGE_SIZE_DEFAULT,
      includeAllRows: true,
      skipKpis: true,
    });

    const pageCall = dbChainCalls[1];
    expect(pageCall?.limit).toBe(10_001);
    expect(pageCall?.offset).toBeUndefined();
  });

  it('filter assembly runs without crash for role + emailLike + showDeleted=true', async () => {
    nextResults = [
      [{ totalUsers: 0, emailVerifiedCount: 0, softDeletedCount: 0 }],
      [],
      [{ rowCount: 0 }],
      [],
    ];

    await loadUsersOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      role: 'founder',
      emailLike: 'alex',
      showDeleted: true,
      page: 1,
      pageSize: USERS_PAGE_SIZE_DEFAULT,
    });

    expect(dbChainCalls.length).toBeGreaterThanOrEqual(3);
  });
});

function makeUser(overrides: Partial<User>): User {
  return {
    id: 1,
    email: 'test@example.com',
    name: 'Test',
    role: 'client_user',
    googleSsoId: null,
    image: null,
    emailVerified: new Date(),
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as User;
}
