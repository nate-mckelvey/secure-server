/**
 * packages/shared/src/ledgered-agent-call.test.ts
 *
 * LOAD-BEARING: every agent call writes exactly one ledger row (except a
 * dormant one), a hard-exceeded reply is withheld from both the caller and
 * the ledger's output column, and nothing — provider or ledger failure —
 * escapes as a throw.
 */

import { describe, it, expect, vi } from 'vitest';

import { AiDisabledError, type AgentChatResult, type AgentProvider } from './ai-provider';
import { DevjockError } from './devjock';
import {
  ledgeredAgentCall,
  type AgentInvocationLedgerRow,
  type LedgeredAgentCallOpts,
} from './ledgered-agent-call';
import type { ResolvedSpendCeiling } from './spend-ceilings';

const T0 = new Date('2026-10-29T10:00:00.000Z');
const T1 = new Date('2026-10-29T10:00:05.000Z');

const CEILING: ResolvedSpendCeiling = {
  hardCapUsd: '0.50',
  softWarnUsd: '0.25',
  timeoutMs: 30_000,
  source: 'agent_config',
};

function reply(over: Partial<AgentChatResult> = {}): AgentChatResult {
  return {
    conversationId: 'conv-1',
    text: 'the answer',
    model: 'sonnet',
    inputTokens: 10,
    outputTokens: 20,
    costUsd: 0.1,
    usageSource: 'devjock_billing',
    ...over,
  };
}

function provider(chat: AgentProvider['chat']): AgentProvider {
  return {
    name: 'devjock',
    isConfigured: () => true,
    listAgents: async () => [],
    readAgent: async () => null,
    chat,
  };
}

function opts(over: Partial<LedgeredAgentCallOpts> = {}): LedgeredAgentCallOpts {
  const clock = [T0, T1];
  return {
    provider: provider(async () => reply()),
    agentId: 399,
    agentSlug: 'client-orchestrator',
    agentName: 'Client orchestrator',
    parent: { kind: 'chat_session', chatSessionId: 12 },
    message: 'hello',
    ceiling: CEILING,
    writeLedgerRow: vi.fn(async () => 501),
    now: () => clock.shift() ?? T1,
    ...over,
  };
}

function writtenRow(o: LedgeredAgentCallOpts): AgentInvocationLedgerRow {
  const mock = o.writeLedgerRow as ReturnType<typeof vi.fn>;
  expect(mock).toHaveBeenCalledOnce();
  return mock.mock.calls[0]![0] as AgentInvocationLedgerRow;
}

describe('ledgeredAgentCall', () => {
  it('ok: returns the reply and ledgers the full row against the parent', async () => {
    const o = opts();
    const outcome = await ledgeredAgentCall(o);
    expect(outcome).toMatchObject({ kind: 'ok', invocationId: 501, verdict: 'ok' });
    expect(writtenRow(o)).toEqual({
      agentSlug: 'client-orchestrator',
      agentName: 'Client orchestrator',
      parent: { kind: 'chat_session', chatSessionId: 12 },
      model: 'sonnet',
      inputTokens: 10,
      outputTokens: 20,
      costUsd: 0.1,
      conversationId: 'conv-1',
      usageSource: 'devjock_billing',
      startedAt: T0,
      completedAt: T1,
      errorMessage: null,
      outputText: 'the answer',
    });
  });

  it('passes the ceiling timeout to the provider, else the fallback', async () => {
    const chat = vi.fn(async () => reply());
    await ledgeredAgentCall(opts({ provider: provider(chat), fallbackTimeoutMs: 5 }));
    expect(chat).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 30_000 }));
    await ledgeredAgentCall(
      opts({
        provider: provider(chat),
        ceiling: { ...CEILING, timeoutMs: null },
        fallbackTimeoutMs: 5,
      })
    );
    expect(chat).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 5 }));
  });

  it('soft_warn: the run proceeds and says so', async () => {
    const o = opts({ provider: provider(async () => reply({ costUsd: 0.3 })) });
    await expect(ledgeredAgentCall(o)).resolves.toMatchObject({ kind: 'ok', verdict: 'soft_warn' });
    expect(writtenRow(o).outputText).toBe('the answer');
  });

  it('a run costing exactly the hard cap passes (strictly-greater-than)', async () => {
    const o = opts({ provider: provider(async () => reply({ costUsd: 0.5 })) });
    await expect(ledgeredAgentCall(o)).resolves.toMatchObject({ kind: 'ok' });
  });

  it('hard_exceeded: withholds the output from the ledger and flags an error row', async () => {
    const o = opts({
      provider: provider(async () => reply({ costUsd: 0.51, text: 'expensive secret' })),
    });
    const outcome = await ledgeredAgentCall(o);
    expect(outcome).toMatchObject({ kind: 'ceiling_exceeded', invocationId: 501 });
    if (outcome.kind !== 'ceiling_exceeded') return;
    expect(outcome.errorMessage).toMatch(/^\[CEILING_EXCEEDED\]/);
    const row = writtenRow(o);
    expect(row.outputText).toBeNull();
    expect(row.errorMessage).toBe(outcome.errorMessage);
    expect(row.costUsd).toBe(0.51);
    expect(JSON.stringify(row)).not.toContain('expensive secret');
  });

  it('provider error: writes a zero-cost error row and returns the message', async () => {
    const o = opts({
      conversationId: 'conv-9',
      provider: provider(async () => {
        throw new DevjockError('HTTP_ERROR', 'upstream 502');
      }),
    });
    const outcome = await ledgeredAgentCall(o);
    expect(outcome).toMatchObject({
      kind: 'error',
      invocationId: 501,
      errorMessage: '[HTTP_ERROR] upstream 502',
    });
    expect(writtenRow(o)).toMatchObject({
      model: 'unknown',
      costUsd: 0,
      conversationId: 'conv-9',
      outputText: null,
      errorMessage: '[HTTP_ERROR] upstream 502',
    });
  });

  it('dormant (AI off or DevJock disabled): no row, no throw', async () => {
    for (const err of [new AiDisabledError(), new DevjockError('DISABLED', 'off')]) {
      const o = opts({
        provider: provider(async () => {
          throw err;
        }),
      });
      await expect(ledgeredAgentCall(o)).resolves.toEqual({ kind: 'dormant' });
      expect(o.writeLedgerRow).not.toHaveBeenCalled();
    }
  });

  it('a failed ledger write is reported and never fails the call', async () => {
    const onLedgerError = vi.fn();
    const o = opts({
      writeLedgerRow: vi.fn(async () => {
        throw new Error('db down');
      }),
      onLedgerError,
    });
    await expect(ledgeredAgentCall(o)).resolves.toMatchObject({
      kind: 'ok',
      invocationId: null,
      reply: { text: 'the answer' },
    });
    expect(onLedgerError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ agentSlug: 'client-orchestrator' })
    );
  });
});
