/**
 * apps/web/lib/admin/load-agent-invocation-detail.test.ts
 *
 * S81 — coverage for loadAgentInvocationDetail.
 *
 * Pure-export targets are tested in load-agent-invocations-overview.test.ts
 * (deriveInvocationOutcome / resolveParentRef / abbreviateModelId). This
 * test file focuses on integration with mocked db chain:
 *   - notFound → null contract
 *   - happy path: full row + parent label + outcome + duration
 *   - output_text truncation at 100KB
 *   - output_text null fallback
 *   - parent hydration: chat_session + user parent types
 *   - parent hydration miss → synthetic fallback
 *   - errored row → outcome = 'error'
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { AgentInvocation } from '@client/db';
import { OUTPUT_TEXT_DISPLAY_MAX_CHARS } from './load-agent-invocation-detail';

const dbChainCalls: Array<{ table: string; limit?: number }> = [];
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
    limit: (n: number) => typeof chain;
    then: (resolve: (rows: unknown[]) => void) => void;
  } = {
    from: () => chain,
    where: () => chain,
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

import { loadAgentInvocationDetail } from './load-agent-invocation-detail';

beforeEach(() => {
  dbChainCalls.length = 0;
  nextResults = [];
});

describe('loadAgentInvocationDetail', () => {
  it('returns null when invocation row does not exist', async () => {
    nextResults = [[]];
    const result = await loadAgentInvocationDetail(999);
    expect(result).toBeNull();
  });

  it('happy path: returns invocation + chat_session parent + outcome ok + computed duration', async () => {
    const inv = makeInvocation({
      id: 42,
      chatSessionId: 100,
      errorMessage: null,
      startedAt: new Date('2026-05-14T11:00:00.000Z'),
      completedAt: new Date('2026-05-14T11:00:02.500Z'),
    });
    nextResults = [
      [inv],
      [{ id: 100, name: 'Demo chat' }], // chat_sessions hydrate
    ];

    const result = await loadAgentInvocationDetail(42);

    expect(result).not.toBeNull();
    expect(result!.invocation.id).toBe(42);
    expect(result!.parent.parentType).toBe('chat_session');
    expect(result!.parent.parentId).toBe(100);
    expect(result!.parent.drilldownUrl).toBe('/admin/chat-sessions/100');
    expect(result!.outcome).toBe('ok');
    expect(result!.durationMs).toBe(2500);
  });

  it('output_text truncation kicks in at 100KB threshold', async () => {
    const longText = 'X'.repeat(OUTPUT_TEXT_DISPLAY_MAX_CHARS + 5000);
    const inv = makeInvocation({
      id: 1,
      chatSessionId: 1,
      outputText: longText,
    });
    nextResults = [[inv], [{ id: 1, name: 'Chat A' }]];

    const result = await loadAgentInvocationDetail(1);

    expect(result!.outputTextTruncated).toBe(true);
    expect(result!.outputTextDisplay!.length).toBe(OUTPUT_TEXT_DISPLAY_MAX_CHARS);
    expect(result!.outputTextOriginalLength).toBe(OUTPUT_TEXT_DISPLAY_MAX_CHARS + 5000);
  });

  it('output_text below threshold is returned full-length, not truncated', async () => {
    const shortText = 'hello world';
    const inv = makeInvocation({
      id: 1,
      chatSessionId: 1,
      outputText: shortText,
    });
    nextResults = [[inv], [{ id: 1, name: 'Chat A' }]];

    const result = await loadAgentInvocationDetail(1);

    expect(result!.outputTextTruncated).toBe(false);
    expect(result!.outputTextDisplay).toBe(shortText);
    expect(result!.outputTextOriginalLength).toBe(shortText.length);
  });

  it('output_text null returns null display + zero original length', async () => {
    const inv = makeInvocation({
      id: 1,
      chatSessionId: 1,
      outputText: null,
    });
    nextResults = [[inv], [{ id: 1, name: 'Chat A' }]];

    const result = await loadAgentInvocationDetail(1);

    expect(result!.outputTextDisplay).toBeNull();
    expect(result!.outputTextTruncated).toBe(false);
    expect(result!.outputTextOriginalLength).toBe(0);
  });

  it('errored invocation: outcome = "error" + parent drilldownUrl still resolves', async () => {
    const inv = makeInvocation({
      id: 1,
      userId: 7,
      errorMessage: 'rate_limited',
    });
    nextResults = [[inv], [{ id: 7, email: 'pm@acme.com', name: 'PM' }]];

    const result = await loadAgentInvocationDetail(1);

    expect(result!.outcome).toBe('error');
    expect(result!.parent.parentType).toBe('user');
    expect(result!.parent.drilldownUrl).toBe('/admin/users/7');
    expect(result!.parent.display).toContain('pm@acme.com');
  });

  it('parent hydration miss → synthetic fallback label', async () => {
    const inv = makeInvocation({
      id: 1,
      chatSessionId: 999,
    });
    nextResults = [
      [inv],
      [], // hydration miss — chat_session#999 does not exist
    ];

    const result = await loadAgentInvocationDetail(1);

    expect(result!.parent.display).toBe('chat_session#999');
    // Drilldown URL still pre-computed — admin can land on /admin/chat-sessions/999
    // which will itself return notFound. The parent FK existence is the loader's
    // contract, not the parent row's freshness.
    expect(result!.parent.drilldownUrl).toBe('/admin/chat-sessions/999');
  });

  it('orphaned row (all FKs null) → "(orphaned)" label, no drilldown', async () => {
    const inv = makeInvocation({
      id: 1,
      chatSessionId: null,
      userId: null,
    });
    nextResults = [[inv]];

    const result = await loadAgentInvocationDetail(1);

    expect(result!.parent.display).toBe('(orphaned)');
    expect(result!.parent.parentType).toBeNull();
    expect(result!.parent.drilldownUrl).toBeNull();
  });

  it('S84 — chat_session parent: drilldown URL points to /admin/chat-sessions/[id]', async () => {
    const inv = makeInvocation({
      id: 1,
      chatSessionId: 50,
    });
    nextResults = [[inv], [{ id: 50, name: 'Demo chat' }]];

    const result = await loadAgentInvocationDetail(1);

    expect(result!.parent.parentType).toBe('chat_session');
    expect(result!.parent.drilldownUrl).toBe('/admin/chat-sessions/50');
    expect(result!.parent.display).toContain('Demo chat');
  });

  it('S84 — user parent: drilldown URL points to /admin/users/[id]', async () => {
    const inv = makeInvocation({
      id: 1,
      userId: 88,
    });
    nextResults = [[inv], [{ id: 88, email: 'pm@acme.com', name: 'PM' }]];

    const result = await loadAgentInvocationDetail(1);

    expect(result!.parent.parentType).toBe('user');
    expect(result!.parent.drilldownUrl).toBe('/admin/users/88');
    expect(result!.parent.display).toContain('pm@acme.com');
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeInvocation(overrides: Partial<AgentInvocation>): AgentInvocation {
  return {
    id: 1,
    agentId: 'compliance-guardian',
    agentName: 'Compliance Guardian',
    model: 'claude-haiku-4-5-20251001',
    inputTokens: 100,
    outputTokens: 200,
    costUsd: '0.0123',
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
