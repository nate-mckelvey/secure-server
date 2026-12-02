/**
 * apps/web/lib/admin/load-chat-session-detail.ts
 *
 * S84 — Server-side loader for the /admin/chat-sessions/[chatSessionId]
 * detail view. Loads a single chat session by id + hydrates owner user +
 * client + FK-linked agent_invocations sub-table.
 *
 * Per Q2 pre-commit: NO message history loaded — chat_messages could be
 * unbounded; admins drill into individual agent_invocations for the LLM
 * call output context via the existing S81 detail view.
 *
 * Returns null when the chatSessionId doesn't exist — the page maps null to
 * notFound() per the canonical admin detail-page pattern.
 */

import {
  db,
  agentInvocations,
  chatSessions,
  clients,
  users,
  eq,
  desc,
  type AgentInvocation,
  type ChatSession,
} from '@client/db';
import { adminScopedQuery } from '@client/shared';

export interface ChatSessionDetailOwner {
  userId: number;
  email: string;
  name: string | null;
}

export interface ChatSessionDetailClient {
  clientId: number;
  name: string;
}

export interface ChatSessionDetail {
  session: ChatSession;
  owner: ChatSessionDetailOwner | null;
  client: ChatSessionDetailClient | null;
  agentInvocations: AgentInvocation[];
}

export async function loadChatSessionDetail(
  chatSessionId: number
): Promise<ChatSessionDetail | null> {
  const rows = await adminScopedQuery('admin.chat_sessions.detail.load_row', async () =>
    db.select().from(chatSessions).where(eq(chatSessions.id, chatSessionId)).limit(1)
  );
  const session = rows[0];
  if (!session) return null;

  const [owner, client, invocations] = await Promise.all([
    hydrateOwner(session),
    hydrateClient(session),
    loadLinkedInvocations(chatSessionId),
  ]);

  return { session, owner, client, agentInvocations: invocations };
}

async function hydrateOwner(session: ChatSession): Promise<ChatSessionDetailOwner | null> {
  if (session.ownerUserId === null || session.ownerUserId === undefined) return null;
  const ownerId = Number(session.ownerUserId);
  const rows = await adminScopedQuery('admin.chat_sessions.detail.hydrate_owner', async () =>
    db
      .select({ id: users.id, email: users.email, name: users.name })
      .from(users)
      .where(eq(users.id, ownerId))
      .limit(1)
  );
  const row = rows[0];
  if (!row) return null;
  return { userId: Number(row.id), email: row.email, name: row.name };
}

async function hydrateClient(session: ChatSession): Promise<ChatSessionDetailClient | null> {
  if (session.clientId === null || session.clientId === undefined) return null;
  const clientId = Number(session.clientId);
  const rows = await adminScopedQuery('admin.chat_sessions.detail.hydrate_client', async () =>
    db
      .select({ id: clients.id, name: clients.name })
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1)
  );
  const row = rows[0];
  if (!row) return null;
  return { clientId: Number(row.id), name: row.name };
}

async function loadLinkedInvocations(chatSessionId: number): Promise<AgentInvocation[]> {
  return adminScopedQuery('admin.chat_sessions.detail.linked_invocations', async () =>
    db
      .select()
      .from(agentInvocations)
      .where(eq(agentInvocations.chatSessionId, chatSessionId))
      .orderBy(desc(agentInvocations.startedAt), desc(agentInvocations.id))
      .limit(500)
  );
}
