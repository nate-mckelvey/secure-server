/**
 * packages/db/src/schema/chat_sessions.ts
 *
 * Conversation threads. Drafted at P0-25; lands in 0000_baseline.
 *
 * Tenant model (per data-model-reference §0000_baseline + §0001):
 *   `chat_sessions` is `[CS]` client-scoped in the long-term schema.
 *   In Phase 0 the `tenant_id` column does not yet exist (added in
 *   0002_tenant_baseline at P1-50a, with backfill from
 *   prospect_session→client mapping); `clientId` is nullable and not yet
 *   FK-constrained.
 *
 *   The @TenantScoped annotation BELOW is therefore set to `user` for
 *   Phase 0 — describing what's enforceable today: chat_sessions are
 *   row-owned by `ownerUserId NOT NULL`, and the eslint
 *   require-tenant-scope rule should accept queries filtered by
 *   `ownerUserId` / `id` (the user-scoped accept list).
 *
 *   At P1-50a, the annotation flips back to `client` ALONGSIDE the
 *   migration that adds tenant_id NOT NULL + tenantScopedQuery wrapping
 *   on every call site. Updating the annotation in lockstep with the
 *   schema keeps the rule honest at every point in time.
 *
 * FK columns to clients / prospect_sessions: nullable in Phase 0 (parent
 * tables don't exist yet); they'll be made FK-constrained in
 * 0002_tenant_baseline once those tables land. No Drizzle references()
 * helper for now — see the matching pattern in agent_invocations.ts.
 */

import { mysqlTable, bigint, varchar, mysqlEnum, datetime, index } from 'drizzle-orm/mysql-core';

import { users } from './users';

export const chatSessionStatus = ['active', 'archived'] as const;
export type ChatSessionStatus = (typeof chatSessionStatus)[number];

/**
 * session_type discriminator. Only the /chat signed-in surface remains; the
 * previous project's anonymous / admin_helper / client_onboarding values
 * were removed in migration 0011.
 */
export const chatSessionType = ['signed_in'] as const;
export type ChatSessionType = (typeof chatSessionType)[number];

/**
 * @TenantScoped user
 *
 * S167 Path CR: `ownerUserId` is nullable (it once carried anonymous
 * homepage sessions). Every remaining insert site sets it.
 */
export const chatSessions = mysqlTable(
  'chat_sessions',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    name: varchar('name', { length: 200 }).notNull(),

    // S167: nullable. Null implies an anonymous-prospect session keyed by
    // prospectSessionId; on signup conversion, UPDATE sets this to the
    // new user id.
    ownerUserId: bigint('owner_user_id', { mode: 'number', unsigned: true }).references(
      () => users.id,
      { onDelete: 'restrict' }
    ),

    // FK to clients. Nullable: platform/admin sessions have no client.
    clientId: bigint('client_id', { mode: 'number', unsigned: true }),

    status: mysqlEnum('status', chatSessionStatus).notNull().default('active'),

    sessionType: mysqlEnum('session_type', chatSessionType).notNull().default('signed_in'),

    lastMessageAt: datetime('last_message_at', { mode: 'date', fsp: 3 }),

    // S229 — admin-helper multi-chat: the DevJock chat_id this session resumes.
    // NULL until the session's first devjockChat turn (new_chat:true) captures
    // the returned chat_id; thereafter every turn resumes the SAME DevJock thread
    // (chat_id passed, new_chat off) so the orchestrator keeps conversational
    // memory while the portal still injects its per-turn context blob. Set only for
    // admin_helper sessions today; NULL for anonymous/signed_in rows.
    devjockChatId: varchar('devjock_chat_id', { length: 128 }),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
    updatedAt: datetime('updated_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
  },
  (t) => ({
    ownerStatusIdx: index('chat_sessions_owner_status_idx').on(t.ownerUserId, t.status),
    clientStatusIdx: index('chat_sessions_client_status_idx').on(t.clientId, t.status),
    lastMessageAtIdx: index('chat_sessions_last_message_at_idx').on(t.lastMessageAt),
    // The next two served the previous project's anonymous-chat and
    // admin-helper surfaces (removed in R1). Harmless; candidates for a later
    // index cleanup.
    anonymousIdx: index('chat_sessions_anonymous_idx').on(t.ownerUserId, t.lastMessageAt),
    ownerSessionTypeLastMessageIdx: index('chat_sessions_owner_session_type_last_message_idx').on(
      t.ownerUserId,
      t.sessionType,
      t.lastMessageAt
    ),
  })
);

export type ChatSession = typeof chatSessions.$inferSelect;
export type NewChatSession = typeof chatSessions.$inferInsert;
