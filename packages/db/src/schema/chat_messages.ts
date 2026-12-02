/**
 * packages/db/src/schema/chat_messages.ts
 *
 * Individual messages in a chat session. Drafted at P0-25; lands in 0000_baseline.
 *
 * Tenant model: `[FK]` — tenant inherited via chat_session_id → chat_sessions.
 * The TenantScoped-inherited annotation (parent=chat_sessions) tells the
 * eslint rule that any direct query against chat_messages must JOIN
 * chat_sessions and filter on its tenant.
 *
 * `agent_invocation_id` is the back-link from a tool/assistant message to the
 * cost row in `agent_invocations`. NULL for plain user/system turns.
 */

import {
  mysqlTable,
  bigint,
  mysqlEnum,
  mediumtext,
  json,
  datetime,
  index,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/mysql-core';

import { chatSessions } from './chat_sessions';
import { agentInvocations } from './agent_invocations';

export const chatMessageRole = ['user', 'assistant', 'system', 'tool'] as const;
export type ChatMessageRole = (typeof chatMessageRole)[number];

/**
 * @TenantScoped inherited parent=chat_sessions
 */
export const chatMessages = mysqlTable(
  'chat_messages',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    chatSessionId: bigint('chat_session_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => chatSessions.id, { onDelete: 'cascade' }),

    role: mysqlEnum('role', chatMessageRole).notNull(),

    contentMarkdown: mediumtext('content_markdown').notNull(),

    // Free-form structured payload — tool inputs/outputs, citation arrays, etc.
    // Schema convention TBD per role at P0-16 (chat skeleton).
    structuredPayload: json('structured_payload'),

    agentInvocationId: bigint('agent_invocation_id', { mode: 'number', unsigned: true }).references(
      () => agentInvocations.id,
      { onDelete: 'set null' }
    ),

    // S37 / Path AG — retry-safe dedup key for optimistic-UI submits. Client
    // generates one UUID per attempt; retries reuse the same UUID. Server
    // checks for an existing row with this key+session before inserting; the
    // composite UNIQUE below is the race-safe backstop. NULL on legacy rows
    // and on non-keyed inserts (e.g., assistant turns, redirect-back cards).
    idempotencyKey: varchar('idempotency_key', { length: 64 }),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),

    // S92 / migration 0025 — soft-delete timestamp. Written by the
    // GDPR-erasure orchestrator (apps/worker/src/orchestrators/gdpr-erasure.ts)
    // when a user's full-erasure cascade runs; closes the S91 element 5
    // schema-gap defensive omission. NULL = not soft-deleted. The role='user'
    // filter on the cascade UPDATE narrows to user-authored turns per the
    // GDPR Article 17 canonical interpretation.
    deletedAt: datetime('deleted_at', { mode: 'date', fsp: 3 }),
  },
  (t) => ({
    sessionCreatedIdx: index('chat_messages_session_created_idx').on(t.chatSessionId, t.createdAt),
    // MySQL UNIQUE treats multiple NULLs as distinct, so this allows many
    // legacy/null-key rows per session while still rejecting duplicate
    // (session_id, idempotency_key) pairs from a retry race.
    sessionIdemUk: uniqueIndex('chat_messages_session_idem_uk').on(
      t.chatSessionId,
      t.idempotencyKey
    ),
  })
);

export type ChatMessage = typeof chatMessages.$inferSelect;
export type NewChatMessage = typeof chatMessages.$inferInsert;
