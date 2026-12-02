/**
 * packages/shared/src/ledgered-agent-call.ts
 *
 * `ledgeredAgentCall()` — the one way the portal runs an AI agent. Every
 * caller (chat orchestrator turns, builder-MCP agent_chat) gets the same three guarantees:
 *
 *   1. SPEND CEILING. The agent's resolved ceiling (spend-ceilings.ts) sets
 *      the call timeout and is checked against the REAL cost once the call
 *      returns. Strictly above the hard cap → the reply is withheld
 *      (`ceiling_exceeded`) and its ledger row is an error row with no
 *      output. Above the soft threshold → the call succeeds with
 *      verdict 'soft_warn' for the caller to log / audit.
 *   2. LEDGER ROW. Exactly one `agent_invocations` row per call that did
 *      work — success, ceiling stop, or provider error (cost 0). A dormant
 *      call (AI switched off) writes nothing: no work, nothing to bill.
 *   3. NEVER THROWS. Provider errors and ledger-write failures come back as
 *      outcomes; a failed ledger write is reported through `onLedgerError`
 *      and the call's result is returned regardless (invocationId null).
 *
 * The ledger writer is injected (`@client/db`'s insertAgentInvocation in
 * production) — @client/db depends on this package, not the reverse.
 */

import { AiDisabledError, type AgentChatResult, type AgentProvider } from './ai-provider';
import { DevjockError } from './devjock';
import {
  buildCeilingExceededError,
  evaluateSpendCeiling,
  type ResolvedSpendCeiling,
} from './spend-ceilings';

/** Which record a ledger row is attributed to — exactly one per row. */
export type AgentInvocationParent =
  | { kind: 'chat_session'; chatSessionId: number }
  | { kind: 'user'; userId: number };

export interface AgentInvocationLedgerRow {
  agentSlug: string;
  agentName: string;
  model: string;
  parent: AgentInvocationParent;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  conversationId: string | null;
  usageSource: string | null;
  startedAt: Date;
  completedAt: Date;
  errorMessage: string | null;
  outputText: string | null;
}

export interface LedgeredAgentCallOpts {
  provider: AgentProvider;
  agentId: number;
  agentSlug: string;
  agentName: string;
  parent: AgentInvocationParent;
  message: string;
  conversationId?: string | null;
  title?: string;
  taskId?: string;
  ceiling: ResolvedSpendCeiling;
  /** Used when the ceiling carries no timeout of its own. */
  fallbackTimeoutMs?: number;
  writeLedgerRow: (row: AgentInvocationLedgerRow) => Promise<number | null>;
  onLedgerError?: (err: unknown, row: AgentInvocationLedgerRow) => void;
  now?: () => Date;
}

export type LedgeredAgentCallOutcome =
  | {
      kind: 'ok';
      invocationId: number | null;
      reply: AgentChatResult;
      verdict: 'ok' | 'soft_warn';
      ceiling: ResolvedSpendCeiling;
    }
  | {
      kind: 'ceiling_exceeded';
      invocationId: number | null;
      /** The withheld reply — for its cost and conversation id; never show its text. */
      reply: AgentChatResult;
      ceiling: ResolvedSpendCeiling;
      errorMessage: string;
    }
  | { kind: 'dormant' }
  | { kind: 'error'; invocationId: number | null; error: unknown; errorMessage: string };

function isDormantError(err: unknown): boolean {
  return err instanceof AiDisabledError || (err instanceof DevjockError && err.code === 'DISABLED');
}

export async function ledgeredAgentCall(
  opts: LedgeredAgentCallOpts
): Promise<LedgeredAgentCallOutcome> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now();

  const ledger = async (
    fields: Omit<AgentInvocationLedgerRow, 'agentSlug' | 'agentName' | 'parent' | 'startedAt'>
  ): Promise<number | null> => {
    const row: AgentInvocationLedgerRow = {
      agentSlug: opts.agentSlug,
      agentName: opts.agentName,
      parent: opts.parent,
      startedAt,
      ...fields,
    };
    try {
      return await opts.writeLedgerRow(row);
    } catch (err) {
      opts.onLedgerError?.(err, row);
      return null;
    }
  };

  let reply: AgentChatResult;
  try {
    reply = await opts.provider.chat({
      agentId: opts.agentId,
      message: opts.message,
      conversationId: opts.conversationId,
      title: opts.title,
      taskId: opts.taskId,
      timeoutMs: opts.ceiling.timeoutMs ?? opts.fallbackTimeoutMs,
    });
  } catch (error) {
    if (isDormantError(error)) return { kind: 'dormant' };
    const errorMessage =
      error instanceof DevjockError
        ? `[${error.code}] ${error.message}`
        : error instanceof Error
          ? error.message
          : String(error);
    const invocationId = await ledger({
      model: 'unknown',
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      conversationId: opts.conversationId ?? null,
      usageSource: null,
      completedAt: now(),
      errorMessage,
      outputText: null,
    });
    return { kind: 'error', invocationId, error, errorMessage };
  }

  const completedAt = now();
  const usage = {
    model: reply.model,
    inputTokens: reply.inputTokens,
    outputTokens: reply.outputTokens,
    costUsd: reply.costUsd,
    conversationId: reply.conversationId,
    usageSource: reply.usageSource,
    completedAt,
  };
  const verdict = evaluateSpendCeiling(reply.costUsd, opts.ceiling);

  if (verdict === 'hard_exceeded') {
    const errorMessage = buildCeilingExceededError({
      agentSlug: opts.agentSlug,
      costUsd: reply.costUsd,
      hardCapUsd: opts.ceiling.hardCapUsd,
      source: opts.ceiling.source,
    });
    const invocationId = await ledger({ ...usage, errorMessage, outputText: null });
    return { kind: 'ceiling_exceeded', invocationId, reply, ceiling: opts.ceiling, errorMessage };
  }

  const invocationId = await ledger({ ...usage, errorMessage: null, outputText: reply.text });
  return { kind: 'ok', invocationId, reply, verdict, ceiling: opts.ceiling };
}
