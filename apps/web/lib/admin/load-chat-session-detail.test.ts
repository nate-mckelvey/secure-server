/**
 * apps/web/lib/admin/load-chat-session-detail.test.ts
 *
 * S84 — coverage for `loadChatSessionDetail`. Mocks the drizzle chain.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { ChatSession } from '@client/db';

const dbChainCalls: Array<{
  table: string;
  where?: unknown;
  orderBy?: unknown;
  limit?: number;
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
    orderBy: (...o: unknown[]) => typeof chain;
    limit: (n: number) => typeof chain;
    then: (resolve: (rows: unknown[]) => void) => void;
  } = {
    from: () => chain,
    where: (w: unknown) => {
      call.where = w;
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

import { loadChatSessionDetail } from './load-chat-session-detail';

beforeEach(() => {
  dbChainCalls.length = 0;
  nextResults = [];
});

describe('loadChatSessionDetail', () => {
  it('returns null when session row not found', async () => {
    nextResults = [[]];
    const result = await loadChatSessionDetail(999);
    expect(result).toBeNull();
  });

  it('loads session + owner + client + linked invocations on happy path', async () => {
    const session = makeSession({ id: 5, ownerUserId: 10, clientId: 100 });
    nextResults = [
      [session],
      [{ id: 10, email: 'pm@acme.com', name: 'PM' }],
      [{ id: 100, name: 'Acme' }],
      [
        {
          id: 200,
          agentId: 'compliance-guardian',
          agentName: 'Compliance Guardian',
          model: 'claude-haiku-4-5',
          chatSessionId: 5,
          serviceOrderId: null,
          brandOsQualityReportId: null,
          prospectSessionId: null,
          userId: null,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: '0.0000',
          startedAt: new Date(),
          completedAt: new Date(),
          errorMessage: null,
          outputText: null,
          createdAt: new Date(),
        },
      ],
    ];

    const result = await loadChatSessionDetail(5);
    expect(result).not.toBeNull();
    expect(result!.session.id).toBe(5);
    expect(result!.owner?.email).toBe('pm@acme.com');
    expect(result!.client?.name).toBe('Acme');
    expect(result!.agentInvocations).toHaveLength(1);
    expect(result!.agentInvocations[0]?.agentId).toBe('compliance-guardian');
  });

  it('returns null owner when ownerUserId is null', async () => {
    // ownerUserId is NOT NULL in schema; defensive path tested anyway.
    const session = makeSession({
      id: 5,
      ownerUserId: null as unknown as number,
      clientId: null,
    });
    nextResults = [[session], []];

    const result = await loadChatSessionDetail(5);
    expect(result?.owner).toBeNull();
    expect(result?.client).toBeNull();
  });

  it('returns null client when clientId is null (pre-conversion session)', async () => {
    const session = makeSession({ id: 5, ownerUserId: 10, clientId: null });
    nextResults = [[session], [{ id: 10, email: 'pm@bigcorp.com', name: null }], []];

    const result = await loadChatSessionDetail(5);
    expect(result?.owner?.email).toBe('pm@bigcorp.com');
    expect(result?.client).toBeNull();
    expect(result?.agentInvocations).toEqual([]);
  });

  it('falls back to null when owner or client hydration row is missing', async () => {
    const session = makeSession({ id: 5, ownerUserId: 999, clientId: 888 });
    nextResults = [[session], [], [], []];

    const result = await loadChatSessionDetail(5);
    expect(result?.owner).toBeNull();
    expect(result?.client).toBeNull();
  });

  it('linked invocations query caps LIMIT at 500', async () => {
    const session = makeSession({ id: 5, ownerUserId: 10, clientId: null });
    nextResults = [[session], [{ id: 10, email: 'pm@acme.com', name: null }], []];

    await loadChatSessionDetail(5);

    // 4th chain call is the linked-invocations query (when clientId is null,
    // client hydration is skipped via early-return, so order is:
    // 1. session, 2. owner, 3. invocations).
    // When clientId is null the inner hydrateClient short-circuits without
    // issuing a chain call, so invocations is at index 2.
    const invCall = dbChainCalls[2];
    expect(invCall?.limit).toBe(500);
  });
});

function makeSession(overrides: Partial<ChatSession>): ChatSession {
  return {
    id: 1,
    name: 'untitled',
    ownerUserId: 1,
    clientId: null,
    prospectSessionId: null,
    status: 'active',
    lastMessageAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as ChatSession;
}
