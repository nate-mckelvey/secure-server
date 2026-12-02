/**
 * apps/web/lib/admin/load-chat-sessions-overview.test.ts
 *
 * S84 — coverage for `loadChatSessionsOverview` with mocked drizzle chain.
 * Clones S81 test structure verbatim.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { resolveAdminPeriod, CHAT_SESSIONS_PAGE_SIZE_DEFAULT } from './load-chat-sessions-overview';
import type { ChatSession } from '@client/db';

// ---------------------------------------------------------------------------
// Mocked drizzle chain
// ---------------------------------------------------------------------------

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

import { loadChatSessionsOverview } from './load-chat-sessions-overview';

const NOW = new Date('2026-05-15T12:00:00.000Z');

beforeEach(() => {
  dbChainCalls.length = 0;
  nextResults = [];
});

// ---------------------------------------------------------------------------
// Loader tests
// ---------------------------------------------------------------------------

describe('loadChatSessionsOverview', () => {
  it('returns empty-shaped result for a period with no chat sessions', async () => {
    nextResults = [
      [{ totalSessions: 0 }],
      [{ distinctClientIdCount: 0, distinctOwnerUserIdCount: 0 }],
      [],
      [{ rowCount: 0 }],
      [],
    ];

    const result = await loadChatSessionsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: CHAT_SESSIONS_PAGE_SIZE_DEFAULT,
    });

    expect(result.totalCount).toBe(0);
    expect(result.rows).toEqual([]);
    expect(result.kpis.totalSessions).toBe(0);
    expect(result.kpis.distinctClientIdCount).toBe(0);
    expect(result.kpis.distinctOwnerUserIdCount).toBe(0);
    expect(result.kpis.byStatus).toEqual({ active: 0, archived: 0 });
  });

  it('aggregates KPIs (totals + distincts + by-status)', async () => {
    nextResults = [
      [{ totalSessions: 25 }],
      [{ distinctClientIdCount: 5, distinctOwnerUserIdCount: 8 }],
      [
        { status: 'active', rowCount: 22 },
        { status: 'archived', rowCount: 3 },
      ],
      [{ rowCount: 25 }],
      [],
    ];

    const result = await loadChatSessionsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: CHAT_SESSIONS_PAGE_SIZE_DEFAULT,
    });

    expect(result.kpis.totalSessions).toBe(25);
    expect(result.kpis.distinctClientIdCount).toBe(5);
    expect(result.kpis.distinctOwnerUserIdCount).toBe(8);
    expect(result.kpis.byStatus.active).toBe(22);
    expect(result.kpis.byStatus.archived).toBe(3);
    expect(result.totalCount).toBe(25);
  });

  it('hydrates page rows with owner user + client + linked invocation counts', async () => {
    const session1 = makeSession({
      id: 1,
      name: 'Brand audit chat',
      ownerUserId: 10,
      clientId: 100,
    });
    const session2 = makeSession({
      id: 2,
      name: 'Pre-sales',
      ownerUserId: 11,
      clientId: null,
    });

    nextResults = [
      [{ totalSessions: 2 }],
      [{ distinctClientIdCount: 1, distinctOwnerUserIdCount: 2 }],
      [{ status: 'active', rowCount: 2 }],
      [{ rowCount: 2 }],
      [session1, session2],
      [
        { id: 10, email: 'pm@acme.com', name: 'PM' },
        { id: 11, email: 'pm@bigcorp.com', name: null },
      ],
      [{ id: 100, name: 'Acme Inc' }],
      [{ chatSessionId: 1, rowCount: 3 }],
    ];

    const result = await loadChatSessionsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: CHAT_SESSIONS_PAGE_SIZE_DEFAULT,
    });

    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.owner?.email).toBe('pm@acme.com');
    expect(result.rows[0]?.client?.name).toBe('Acme Inc');
    expect(result.rows[0]?.linkedInvocationsCount).toBe(3);
    expect(result.rows[1]?.owner?.email).toBe('pm@bigcorp.com');
    expect(result.rows[1]?.client).toBeNull();
    expect(result.rows[1]?.linkedInvocationsCount).toBe(0);
  });

  it('falls back to null labels when hydration row is missing', async () => {
    const session = makeSession({
      id: 1,
      name: 'Orphaned owner',
      ownerUserId: 999,
      clientId: 888,
    });

    nextResults = [
      [{ totalSessions: 1 }],
      [{ distinctClientIdCount: 1, distinctOwnerUserIdCount: 1 }],
      [{ status: 'active', rowCount: 1 }],
      [{ rowCount: 1 }],
      [session],
      [],
      [],
      [],
    ];

    const result = await loadChatSessionsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: CHAT_SESSIONS_PAGE_SIZE_DEFAULT,
    });

    expect(result.rows[0]?.owner).toBeNull();
    expect(result.rows[0]?.client).toBeNull();
    expect(result.rows[0]?.linkedInvocationsCount).toBe(0);
  });

  it('respects pagination — page 2 issues offset = pageSize', async () => {
    nextResults = [
      [{ totalSessions: 250 }],
      [{ distinctClientIdCount: 30, distinctOwnerUserIdCount: 80 }],
      [{ status: 'active', rowCount: 250 }],
      [{ rowCount: 250 }],
      [],
    ];

    await loadChatSessionsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 2,
      pageSize: 100,
    });

    // 5th chain is loadPageRows; assert LIMIT + OFFSET.
    const pageCall = dbChainCalls[4];
    expect(pageCall?.limit).toBe(100);
    expect(pageCall?.offset).toBe(100);
  });

  it('skipKpis: true returns zeroed KPIs without issuing KPI queries', async () => {
    nextResults = [[{ rowCount: 0 }], []];

    const result = await loadChatSessionsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: CHAT_SESSIONS_PAGE_SIZE_DEFAULT,
      skipKpis: true,
    });

    expect(result.kpis.totalSessions).toBe(0);
    expect(result.kpis.byStatus.active).toBe(0);
    // Only 2 chain calls: countMatching + loadPageRows.
    expect(dbChainCalls).toHaveLength(2);
  });

  it('includeAllRows: true issues LIMIT EXPORT_MAX_ROWS+1 without OFFSET', async () => {
    nextResults = [[{ rowCount: 5 }], []];

    await loadChatSessionsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: CHAT_SESSIONS_PAGE_SIZE_DEFAULT,
      includeAllRows: true,
      skipKpis: true,
    });

    const pageCall = dbChainCalls[1];
    expect(pageCall?.limit).toBe(10_001);
    expect(pageCall?.offset).toBeUndefined();
  });

  it('filter assembly runs without crash for status + clientId + nameLike', async () => {
    nextResults = [
      [{ totalSessions: 0 }],
      [{ distinctClientIdCount: 0, distinctOwnerUserIdCount: 0 }],
      [],
      [{ rowCount: 0 }],
      [],
    ];

    await loadChatSessionsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      status: 'archived',
      clientId: 42,
      nameLike: 'brand',
      page: 1,
      pageSize: CHAT_SESSIONS_PAGE_SIZE_DEFAULT,
    });

    expect(dbChainCalls.length).toBeGreaterThanOrEqual(4);
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSession(overrides: Partial<ChatSession>): ChatSession {
  return {
    id: 1,
    name: 'untitled',
    ownerUserId: 1,
    clientId: null,
    prospectSessionId: null,
    status: 'active',
    lastMessageAt: new Date('2026-05-14T12:00:00.000Z'),
    createdAt: new Date('2026-05-14T11:00:00.000Z'),
    updatedAt: new Date('2026-05-14T11:00:00.000Z'),
    ...overrides,
  } as ChatSession;
}
