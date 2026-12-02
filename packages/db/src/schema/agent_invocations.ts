/**
 * packages/db/src/schema/agent_invocations.ts
 *
 * Cost / observability ledger for every AI agent call.
 *
 * Tenant model:
 *   `agent_invocations` is `[FK]` — tenant is INHERITED via JOIN to one of:
 *     - chat_session_id → chat_sessions.client_id (the common path)
 *     - user_id         → users (admin/internal-only calls)
 *
 * The TenantScoped-inherited annotation requires a single `parent=` value.
 * We pick `chat_sessions` (the most common parent) so the eslint rule
 * join-walks correctly for chat-attributed invocations. Queries pivoting on
 * user_id must wrap in `adminScopedQuery(reason, fn)` to bypass — same as
 * the cross-tenant case.
 */

import {
  mysqlTable,
  bigint,
  varchar,
  int,
  decimal,
  datetime,
  text,
  longtext,
  index,
} from 'drizzle-orm/mysql-core';

import { chatSessions } from './chat_sessions';
import { users } from './users';

/**
 * @TenantScoped inherited parent=chat_sessions
 */
export const agentInvocations = mysqlTable(
  'agent_invocations',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    // Agent slug (e.g. 'client-orchestrator')
    agentId: varchar('agent_id', { length: 100 }).notNull(),
    // Human-readable display name; denormalized for log-grep without JOIN
    agentName: varchar('agent_name', { length: 200 }).notNull(),
    // Underlying model (e.g. 'claude-haiku-4-5-20251001'); captured from
    // the response so a model swap on the agent leaves historical rows
    // attributing to the model that actually ran.
    model: varchar('model', { length: 100 }).notNull(),

    inputTokens: int('input_tokens').notNull().default(0),
    outputTokens: int('output_tokens').notNull().default(0),
    // 8 decimal places (migration 0002, widened from 4) to hold DevJock's
    // billing-ledger cost verbatim — per-chat costs on cheap models run well
    // below $0.001 and were truncating at scale 4.
    costUsd: decimal('cost_usd', { precision: 12, scale: 8 }).notNull().default('0.00000000'),

    // One of the two FK columns is non-null per row.
    chatSessionId: bigint('chat_session_id', { mode: 'number', unsigned: true }).references(
      () => chatSessions.id,
      { onDelete: 'set null' }
    ),
    userId: bigint('user_id', { mode: 'number', unsigned: true }).references(() => users.id, {
      onDelete: 'set null',
    }),

    // Migration 0002 — the DevJock chat session this invocation ran in,
    // exactly as chat_with_agent returned it. Lets any row be re-reconciled
    // against DevJock's billing ledger
    // (GET /v1.0/billing/chat-token-usage?chat_id=N) after the fact. NULL =
    // pre-feature row, dormant-stub path, or DevJock omitted the id.
    devjockChatId: varchar('devjock_chat_id', { length: 64 }),
    // Where the token/cost figures on this row came from:
    // 'devjock_billing' (real, from their ledger) | 'char_based' (local
    // heuristic estimate). NULL = pre-feature row (estimates).
    usageSource: varchar('usage_source', { length: 20 }),

    startedAt: datetime('started_at', { mode: 'date', fsp: 3 }).notNull(),
    completedAt: datetime('completed_at', { mode: 'date', fsp: 3 }),
    errorMessage: text('error_message'),

    // Raw agent text response (LONGTEXT, up to 4 GB). Populated on the
    // success path; NULL on error / dormant paths. Writers defensively
    // slice at write time even though the column itself can hold ~4 GB.
    outputText: longtext('output_text'),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),

    // Soft-delete timestamp. Written by the GDPR-erasure orchestrator
    // (apps/worker/src/orchestrators/gdpr-erasure.ts) when a user's
    // full-erasure cascade runs. NULL = not soft-deleted. The cascade
    // UPDATE filters by userId so only invocations attributed to the
    // erasure subject are soft-deleted.
    deletedAt: datetime('deleted_at', { mode: 'date', fsp: 3 }),
  },
  (t) => ({
    // Per-agent time-window query (cost circuit breaker)
    agentStartedIdx: index('agent_invocations_agent_started_idx').on(t.agentId, t.startedAt),
    chatSessionIdx: index('agent_invocations_chat_session_idx').on(t.chatSessionId),
    // Billing-ledger reconciliation lookup by DevJock chat id.
    devjockChatIdx: index('agent_invocations_devjock_chat_idx').on(t.devjockChatId),
    // Time-window queries (e.g. "all invocations in last 24h")
    startedAtIdx: index('agent_invocations_started_at_idx').on(t.startedAt),
  })
);

export type AgentInvocation = typeof agentInvocations.$inferSelect;
export type NewAgentInvocation = typeof agentInvocations.$inferInsert;
