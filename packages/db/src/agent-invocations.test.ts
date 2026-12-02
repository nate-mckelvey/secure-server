/**
 * packages/db/src/agent-invocations.test.ts
 *
 * The single agent_invocations writer: one parent column per row, column
 * limits applied, cost as an 8-place decimal string, the insert id
 * returned.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  values: vi.fn(),
  result: [{ insertId: 42 }] as unknown,
}));

vi.mock('./index', () => ({
  db: {
    insert: () => ({
      values: (v: unknown) => {
        mocks.values(v);
        return Promise.resolve(mocks.result);
      },
    }),
  },
}));

import type { AgentInvocationLedgerRow } from '@client/shared';

import {
  AGENT_INVOCATION_ERROR_MAX_CHARS,
  AGENT_INVOCATION_OUTPUT_MAX_CHARS,
  insertAgentInvocation,
} from './agent-invocations';

const START = new Date('2026-10-29T10:00:00.000Z');
const END = new Date('2026-10-29T10:00:03.000Z');

function row(over: Partial<AgentInvocationLedgerRow> = {}): AgentInvocationLedgerRow {
  return {
    agentSlug: 'client-orchestrator',
    agentName: 'Client orchestrator',
    model: 'sonnet',
    parent: { kind: 'chat_session', chatSessionId: 7 },
    inputTokens: 1,
    outputTokens: 2,
    costUsd: 0.012345678,
    conversationId: 'conv-1',
    usageSource: 'devjock_billing',
    startedAt: START,
    completedAt: END,
    errorMessage: null,
    outputText: 'hi',
    ...over,
  };
}

function written(): Record<string, unknown> {
  return mocks.values.mock.calls.at(-1)![0] as Record<string, unknown>;
}

beforeEach(() => {
  mocks.values.mockClear();
  mocks.result = [{ insertId: 42 }];
});

describe('insertAgentInvocation', () => {
  it('writes the row and returns the insert id', async () => {
    await expect(insertAgentInvocation(row())).resolves.toBe(42);
    expect(written()).toEqual({
      agentId: 'client-orchestrator',
      agentName: 'Client orchestrator',
      model: 'sonnet',
      chatSessionId: 7,
      inputTokens: 1,
      outputTokens: 2,
      costUsd: '0.01234568',
      devjockChatId: 'conv-1',
      usageSource: 'devjock_billing',
      startedAt: START,
      completedAt: END,
      errorMessage: null,
      outputText: 'hi',
      createdAt: END,
    });
  });

  it.each([
    [{ kind: 'chat_session', chatSessionId: 5 }, { chatSessionId: 5 }],
    [{ kind: 'user', userId: 9 }, { userId: 9 }],
  ] as const)('sets exactly one parent column (%o)', async (parent, column) => {
    await insertAgentInvocation(row({ parent }));
    const values = written();
    expect(values).toMatchObject(column);
    for (const key of ['chatSessionId', 'userId']) {
      if (!(key in column)) expect(values).not.toHaveProperty(key);
    }
  });

  it('applies the column limits', async () => {
    await insertAgentInvocation(
      row({
        agentSlug: 's'.repeat(150),
        agentName: 'n'.repeat(300),
        model: 'm'.repeat(150),
        conversationId: 'c'.repeat(80),
        errorMessage: 'e'.repeat(AGENT_INVOCATION_ERROR_MAX_CHARS + 10),
        outputText: 'o'.repeat(AGENT_INVOCATION_OUTPUT_MAX_CHARS + 10),
      })
    );
    const values = written();
    expect((values.agentId as string).length).toBe(100);
    expect((values.agentName as string).length).toBe(200);
    expect((values.model as string).length).toBe(100);
    expect((values.devjockChatId as string).length).toBe(64);
    expect((values.errorMessage as string).length).toBe(AGENT_INVOCATION_ERROR_MAX_CHARS);
    expect((values.outputText as string).length).toBe(AGENT_INVOCATION_OUTPUT_MAX_CHARS);
  });

  it('returns null when the driver reports no id, and lets a db error throw', async () => {
    mocks.result = [{}];
    await expect(insertAgentInvocation(row())).resolves.toBeNull();
    mocks.values.mockImplementationOnce(() => {
      throw new Error('db down');
    });
    await expect(insertAgentInvocation(row())).rejects.toThrow('db down');
  });
});
