/**
 * packages/db/src/agent-invocations.ts
 *
 * The ONE writer for the `agent_invocations` cost ledger. Every AI call —
 * chat orchestrator turns and builder-MCP agent_chat — lands its row through `insertAgentInvocation`, normally via
 * `ledgeredAgentCall` (@client/shared), which also enforces the spend
 * ceiling. Column limits and the cost decimal format are applied here once.
 *
 * Attribution: exactly one parent per row (the chat session, or the user
 * who ran it); the other parent column stays NULL.
 *
 * Throws on a database error; callers decide how to report it (the ledger
 * is best-effort — a failed write never fails the call it records).
 */

import type { AgentInvocationLedgerRow } from '@client/shared';

import { db } from './index';
import { agentInvocations } from './schema/agent_invocations';

/** Cap on the raw agent text persisted into `output_text`. */
export const AGENT_INVOCATION_OUTPUT_MAX_CHARS = 1_000_000;
/** Cap on `error_message`. */
export const AGENT_INVOCATION_ERROR_MAX_CHARS = 4_000;

function parentColumns(parent: AgentInvocationLedgerRow['parent']) {
  switch (parent.kind) {
    case 'chat_session':
      return { chatSessionId: parent.chatSessionId };
    case 'user':
      return { userId: parent.userId };
  }
}

/** Inserts one ledger row and returns its id (null if the driver gave none). */
export async function insertAgentInvocation(row: AgentInvocationLedgerRow): Promise<number | null> {
  const result = await db.insert(agentInvocations).values({
    agentId: row.agentSlug.slice(0, 100),
    agentName: row.agentName.slice(0, 200),
    model: row.model.slice(0, 100),
    ...parentColumns(row.parent),
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    costUsd: row.costUsd.toFixed(8),
    devjockChatId: row.conversationId ? row.conversationId.slice(0, 64) : null,
    usageSource: row.usageSource,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    errorMessage: row.errorMessage?.slice(0, AGENT_INVOCATION_ERROR_MAX_CHARS) ?? null,
    outputText: row.outputText?.slice(0, AGENT_INVOCATION_OUTPUT_MAX_CHARS) ?? null,
    createdAt: row.completedAt,
  });
  // drizzle-orm mysql2: insert resolves to [ResultSetHeader, …].
  const header = (Array.isArray(result) ? result[0] : result) as { insertId?: unknown } | undefined;
  const insertId = header?.insertId;
  return typeof insertId === 'number' && insertId > 0 ? insertId : null;
}
