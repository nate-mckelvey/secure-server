/**
 * apps/web/lib/admin/load-agent-invocations-overview.test.ts
 *
 * S81 — coverage for the pure exports of the agent-invocations-overview
 * loader + full integration with mocked drizzle chain.
 *
 * Pure-export targets:
 *   - `deriveInvocationOutcome` (errorMessage IS NULL → 'ok' else 'error')
 *   - `abbreviateModelId` (claude-{kind}-{N}-{M} → {kind}-{N}.{M})
 *   - `resolveParentRef` (canonical FK priority order)
 *
 * Integration target: `loadAgentInvocationsOverview` with mocked db +
 * adminScopedQuery (canonical S79 partial-mock shape).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  deriveInvocationOutcome,
  abbreviateModelId,
  resolveParentRef,
  resolveAdminPeriod,
  INVOCATIONS_PAGE_SIZE_DEFAULT,
} from './load-agent-invocations-overview';
import type { AgentInvocation } from '@client/db';

// ---------------------------------------------------------------------------
// deriveInvocationOutcome
// ---------------------------------------------------------------------------

describe('deriveInvocationOutcome', () => {
  it('returns "ok" when errorMessage is null', () => {
    expect(deriveInvocationOutcome({ errorMessage: null })).toBe('ok');
  });
  it('returns "ok" when errorMessage is undefined (defensive)', () => {
    expect(deriveInvocationOutcome({ errorMessage: undefined as unknown as null })).toBe('ok');
  });
  it('returns "error" for a non-empty errorMessage string', () => {
    expect(deriveInvocationOutcome({ errorMessage: 'rate_limited' })).toBe('error');
  });
  it('returns "error" even for an empty-string errorMessage (presence-only signal)', () => {
    expect(deriveInvocationOutcome({ errorMessage: '' })).toBe('error');
  });
});

// ---------------------------------------------------------------------------
// abbreviateModelId
// ---------------------------------------------------------------------------

describe('abbreviateModelId', () => {
  it('abbreviates a haiku model id with date suffix', () => {
    expect(abbreviateModelId('claude-haiku-4-5-20251001')).toBe('haiku-4.5');
  });
  it('abbreviates a sonnet model id without date suffix', () => {
    expect(abbreviateModelId('claude-sonnet-4-6')).toBe('sonnet-4.6');
  });
  it('abbreviates an opus model id', () => {
    expect(abbreviateModelId('claude-opus-4-7')).toBe('opus-4.7');
  });
  it('returns the input unchanged for an unrecognized shape', () => {
    expect(abbreviateModelId('gpt-4-turbo')).toBe('gpt-4-turbo');
    expect(abbreviateModelId('claude-instant-1')).toBe('claude-instant-1');
  });
});

// ---------------------------------------------------------------------------
// resolveParentRef (canonical FK priority order)
// ---------------------------------------------------------------------------

describe('resolveParentRef', () => {
  const blank = {
    chatSessionId: null,
    userId: null,
  };

  it('resolves chat_session when chatSessionId is set', () => {
    expect(resolveParentRef({ ...blank, chatSessionId: 5 })).toEqual({
      parentType: 'chat_session',
      parentId: 5,
    });
  });
  it('resolves user when only userId is set', () => {
    expect(resolveParentRef({ ...blank, userId: 9 })).toEqual({
      parentType: 'user',
      parentId: 9,
    });
  });
  it('chat_session wins over user when both set (priority order)', () => {
    // Should never happen in practice (writer enforces mutual exclusion) —
    // defensive priority assertion guards the rendering layer.
    expect(resolveParentRef({ ...blank, chatSessionId: 100, userId: 7 })).toEqual({
      parentType: 'chat_session',
      parentId: 100,
    });
  });
  it('returns null when ALL FKs are null (orphaned)', () => {
    expect(resolveParentRef(blank)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// loadAgentInvocationsOverview — integration with mocked db chain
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

import { loadAgentInvocationsOverview } from './load-agent-invocations-overview';

const NOW = new Date('2026-05-14T12:00:00.000Z');

beforeEach(() => {
  dbChainCalls.length = 0;
  nextResults = [];
});

describe('loadAgentInvocationsOverview', () => {
  it('returns empty-shaped result for a period with no invocations', async () => {
    nextResults = [
      [], // by_agent
      [{ totalInvocations: 0, totalCostUsd: '0', totalInputTokens: 0, totalOutputTokens: 0 }],
      [{ errorCount: 0 }],
      [{ chatSessionCount: 0, userCount: 0 }],
      [{ rowCount: 0 }],
      [], // page rows
    ];

    const result = await loadAgentInvocationsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: INVOCATIONS_PAGE_SIZE_DEFAULT,
    });

    expect(result.totalCount).toBe(0);
    expect(result.rows).toEqual([]);
    expect(result.kpis.totalInvocations).toBe(0);
    expect(result.kpis.totalCostUsd).toBe(0);
    expect(result.kpis.errorCount).toBe(0);
    expect(result.kpis.byAgent).toEqual([]);
    expect(result.kpis.distinctAgentIdCount).toBe(0);
    expect(result.kpis.byParentType.chat_session).toBe(0);
  });

  it('aggregates KPIs (totals + per-agent + per-parent-type + error count)', async () => {
    nextResults = [
      [
        { agentId: 'compliance-guardian', rowCount: 5, totalCostUsd: '0.1234' },
        { agentId: 'channel-strategist', rowCount: 3, totalCostUsd: '0.0567' },
      ],
      [
        {
          totalInvocations: 8,
          totalCostUsd: '0.1801',
          totalInputTokens: 12500,
          totalOutputTokens: 4200,
        },
      ],
      [{ errorCount: 1 }],
      [{ chatSessionCount: 5, userCount: 3 }],
      [{ rowCount: 8 }],
      [], // page rows
    ];

    const result = await loadAgentInvocationsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: INVOCATIONS_PAGE_SIZE_DEFAULT,
    });

    expect(result.kpis.totalInvocations).toBe(8);
    expect(result.kpis.totalCostUsd).toBeCloseTo(0.1801);
    expect(result.kpis.totalInputTokens).toBe(12500);
    expect(result.kpis.totalOutputTokens).toBe(4200);
    expect(result.kpis.errorCount).toBe(1);
    expect(result.kpis.byAgent).toHaveLength(2);
    expect(result.kpis.byAgent[0]?.agentId).toBe('compliance-guardian');
    expect(result.kpis.byAgent[0]?.rowCount).toBe(5);
    expect(result.kpis.distinctAgentIdCount).toBe(2);
    expect(result.kpis.byParentType.chat_session).toBe(5);
    expect(result.kpis.byParentType.user).toBe(3);
    expect(result.totalCount).toBe(8);
  });

  it('caps byAgent at top-10 and surfaces total distinct count via distinctAgentIdCount', async () => {
    const rawAgents = Array.from({ length: 15 }, (_, i) => ({
      agentId: `agent-${i}`,
      rowCount: 20 - i,
      totalCostUsd: '0.01',
    }));
    nextResults = [
      rawAgents,
      [
        {
          totalInvocations: 150,
          totalCostUsd: '1.5',
          totalInputTokens: 0,
          totalOutputTokens: 0,
        },
      ],
      [{ errorCount: 0 }],
      [{ chatSessionCount: 150, userCount: 0 }],
      [{ rowCount: 150 }],
      [],
    ];

    const result = await loadAgentInvocationsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: INVOCATIONS_PAGE_SIZE_DEFAULT,
    });

    expect(result.kpis.byAgent).toHaveLength(10);
    expect(result.kpis.distinctAgentIdCount).toBe(15);
    expect(result.kpis.byAgent[0]?.agentId).toBe('agent-0'); // highest count
  });

  it('hydrates parent labels for chat_session + user', async () => {
    const inv1 = makeInvocation({
      id: 1,
      agentId: 'a',
      chatSessionId: 50,
    });
    const inv2 = makeInvocation({
      id: 2,
      agentId: 'b',
      userId: 88,
    });

    nextResults = [
      [],
      [
        {
          totalInvocations: 2,
          totalCostUsd: '0',
          totalInputTokens: 0,
          totalOutputTokens: 0,
        },
      ],
      [{ errorCount: 0 }],
      [{ chatSessionCount: 1, userCount: 1 }],
      [{ rowCount: 2 }],
      [inv1, inv2],
      [{ id: 50, name: 'Demo chat' }], // chat_sessions hydrate
      [{ id: 88, email: 'pm@acme.com', name: 'PM' }], // users hydrate
    ];

    const result = await loadAgentInvocationsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: INVOCATIONS_PAGE_SIZE_DEFAULT,
    });

    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.parent.parentType).toBe('chat_session');
    expect(result.rows[0]?.parent.drilldownUrl).toBe('/admin/chat-sessions/50');
    expect(result.rows[0]?.parent.display).toContain('Demo chat');
    expect(result.rows[1]?.parent.parentType).toBe('user');
    expect(result.rows[1]?.parent.drilldownUrl).toBe('/admin/users/88');
    expect(result.rows[1]?.parent.display).toContain('pm@acme.com');
  });

  it('S84 — chat_session + user parents produce drilldown URLs (closes dormant drilldowns)', async () => {
    const chatInv = makeInvocation({
      id: 10,
      agentId: 'website-messaging-writer',
      chatSessionId: 77,
    });
    const userInv = makeInvocation({
      id: 11,
      agentId: 'admin-tool',
      userId: 88,
    });

    nextResults = [
      [],
      [{ totalInvocations: 2, totalCostUsd: '0', totalInputTokens: 0, totalOutputTokens: 0 }],
      [{ errorCount: 0 }],
      [{ chatSessionCount: 1, userCount: 1 }],
      [{ rowCount: 2 }],
      [chatInv, userInv],
      [{ id: 77, name: 'Demo chat' }], // chat sessions
      [{ id: 88, email: 'pm@acme.com', name: 'PM' }], // users
    ];

    const result = await loadAgentInvocationsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: INVOCATIONS_PAGE_SIZE_DEFAULT,
    });

    expect(result.rows[0]?.parent.drilldownUrl).toBe('/admin/chat-sessions/77');
    expect(result.rows[1]?.parent.drilldownUrl).toBe('/admin/users/88');
  });

  it('falls back to a synthetic parent label when hydration row is missing', async () => {
    const inv = makeInvocation({
      id: 1,
      agentId: 'a',
      chatSessionId: 999,
    });

    nextResults = [
      [],
      [{ totalInvocations: 1, totalCostUsd: '0', totalInputTokens: 0, totalOutputTokens: 0 }],
      [{ errorCount: 0 }],
      [{ chatSessionCount: 1, userCount: 0 }],
      [{ rowCount: 1 }],
      [inv],
      [], // chat sessions — hydration miss
    ];

    const result = await loadAgentInvocationsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: INVOCATIONS_PAGE_SIZE_DEFAULT,
    });

    expect(result.rows[0]?.parent.display).toBe('chat_session#999');
    expect(result.rows[0]?.parent.drilldownUrl).toBe('/admin/chat-sessions/999');
  });

  it('marks outcome correctly per row (ok vs error)', async () => {
    const okInv = makeInvocation({ id: 1, errorMessage: null, chatSessionId: 1 });
    const errInv = makeInvocation({
      id: 2,
      errorMessage: 'rate_limited',
      chatSessionId: 2,
    });

    nextResults = [
      [],
      [{ totalInvocations: 2, totalCostUsd: '0', totalInputTokens: 0, totalOutputTokens: 0 }],
      [{ errorCount: 1 }],
      [{ chatSessionCount: 2, userCount: 0 }],
      [{ rowCount: 2 }],
      [okInv, errInv],
      [
        { id: 1, name: 'Chat A' },
        { id: 2, name: 'Chat B' },
      ],
    ];

    const result = await loadAgentInvocationsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: INVOCATIONS_PAGE_SIZE_DEFAULT,
    });

    expect(result.rows[0]?.outcome).toBe('ok');
    expect(result.rows[1]?.outcome).toBe('error');
  });

  it('computes durationMs from startedAt → completedAt when both present', async () => {
    const inv = makeInvocation({
      id: 1,
      chatSessionId: 1,
      startedAt: new Date('2026-05-14T11:00:00.000Z'),
      completedAt: new Date('2026-05-14T11:00:01.250Z'),
    });

    nextResults = [
      [],
      [{ totalInvocations: 1, totalCostUsd: '0', totalInputTokens: 0, totalOutputTokens: 0 }],
      [{ errorCount: 0 }],
      [{ chatSessionCount: 1, userCount: 0 }],
      [{ rowCount: 1 }],
      [inv],
      [{ id: 1, name: 'Chat A' }],
    ];

    const result = await loadAgentInvocationsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: INVOCATIONS_PAGE_SIZE_DEFAULT,
    });

    expect(result.rows[0]?.durationMs).toBe(1250);
  });

  it('returns durationMs=null when completedAt is null (in-flight or errored before completion)', async () => {
    const inv = makeInvocation({
      id: 1,
      chatSessionId: 1,
      startedAt: new Date('2026-05-14T11:00:00.000Z'),
      completedAt: null,
    });

    nextResults = [
      [],
      [{ totalInvocations: 1, totalCostUsd: '0', totalInputTokens: 0, totalOutputTokens: 0 }],
      [{ errorCount: 0 }],
      [{ chatSessionCount: 1, userCount: 0 }],
      [{ rowCount: 1 }],
      [inv],
      [{ id: 1, name: 'Chat A' }],
    ];

    const result = await loadAgentInvocationsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 1,
      pageSize: INVOCATIONS_PAGE_SIZE_DEFAULT,
    });

    expect(result.rows[0]?.durationMs).toBeNull();
  });

  it('respects pagination — page 2 issues offset = pageSize', async () => {
    nextResults = [
      [],
      [{ totalInvocations: 250, totalCostUsd: '0', totalInputTokens: 0, totalOutputTokens: 0 }],
      [{ errorCount: 0 }],
      [{ chatSessionCount: 250, userCount: 0 }],
      [{ rowCount: 250 }],
      [], // page 2 empty in this stub
    ];

    await loadAgentInvocationsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      page: 2,
      pageSize: 100,
    });

    // The 6th chain call is loadPageRows; assert LIMIT + OFFSET.
    const pageCall = dbChainCalls[5];
    expect(pageCall?.limit).toBe(100);
    expect(pageCall?.offset).toBe(100);
  });

  it('errorOnly filter narrows to errored rows (filter assembly runs without crash)', async () => {
    nextResults = [
      [],
      [{ totalInvocations: 0, totalCostUsd: '0', totalInputTokens: 0, totalOutputTokens: 0 }],
      [{ errorCount: 0 }],
      [{ chatSessionCount: 0, userCount: 0 }],
      [{ rowCount: 0 }],
      [],
    ];

    await loadAgentInvocationsOverview({
      period: resolveAdminPeriod('trailing_30d', undefined, undefined, NOW),
      errorOnly: true,
      agentId: 'compliance-guardian',
      model: 'claude-haiku-4-5-20251001',
      parentType: 'chat_session',
      parentId: 7,
      page: 1,
      pageSize: INVOCATIONS_PAGE_SIZE_DEFAULT,
    });

    expect(dbChainCalls.length).toBeGreaterThanOrEqual(5);
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeInvocation(overrides: Partial<AgentInvocation>): AgentInvocation {
  return {
    id: 1,
    agentId: 'a',
    agentName: 'A',
    model: 'claude-haiku-4-5-20251001',
    inputTokens: 0,
    outputTokens: 0,
    costUsd: '0.0000',
    chatSessionId: null,
    userId: null,
    startedAt: new Date('2026-05-14T11:00:00.000Z'),
    completedAt: new Date('2026-05-14T11:00:00.500Z'),
    errorMessage: null,
    outputText: null,
    createdAt: new Date('2026-05-14T11:00:00.000Z'),
    ...overrides,
  } as AgentInvocation;
}
