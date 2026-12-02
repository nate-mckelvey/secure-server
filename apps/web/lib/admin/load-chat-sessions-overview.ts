/**
 * apps/web/lib/admin/load-chat-sessions-overview.ts
 *
 * P15-65f-admin-chat-sessions / S84 — Server-side loader for the
 * /admin/chat-sessions admin observability surface (SEVENTH admin
 * observability surface).
 *
 * Clones S81 `load-agent-invocations-overview` structure verbatim with
 * surgical edits. Second surface (after S83 keyword-research-cache) that
 * inherits BOTH the S81 (browse) + S82 (CSV/JSON egress) canonical
 * templates from day one.
 *
 * Operationalizes ops debugging of "what user-facing chat threads exist +
 * which agents fired in them + which clients own them" — admins can now
 * browse chat_sessions by URL filter instead of writing ad-hoc SQL.
 *
 * Why no new schema-adjacent helper:
 *   chat_sessions writes go through the chat orchestrator (apps/web write
 *   path on first user message + lastMessageAt bump on every subsequent
 *   message). This loader does pure reads. Schema-adjacent helpers stay
 *   at 8 (no new helper at S84).
 *
 * Period axis (R-driven decision, owner sign-off):
 *   chat_sessions has a dedicated `chat_sessions_last_message_at_idx`
 *   index on `last_message_at` but NO index on `created_at`. Period filter
 *   uses `last_message_at` to match schema intent + the canonical
 *   ops-debugging Q ("which sessions had activity recently?"). Sessions
 *   with NULL `last_message_at` (created-but-no-messages) are excluded from
 *   period-filtered views; visible when no period filter is active.
 *
 * Pure observability surface contract — ZERO Server Actions:
 *   chat_sessions is managed by the chat orchestrator (apps/web + worker)
 *   + the user-facing flow. Admin has no legitimate write semantics —
 *   force-close / re-open / etc. would have user-facing blast radius.
 *   Deferred to S85+ Server Action surface IF a concrete admin write-need
 *   emerges (per S81 codification).
 */

import {
  db,
  agentInvocations,
  chatSessions,
  clients,
  users,
  eq,
  and,
  desc,
  gte,
  inArray,
  isNotNull,
  like,
  lt,
  sql,
  type ChatSession,
  type ChatSessionStatus,
} from '@client/db';
import { adminScopedQuery } from '@client/shared';

import {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  type AdminPeriodPreset,
  type ResolvedAdminPeriod,
} from './_lib/resolve-admin-period';
import { EXPORT_MAX_ROWS } from './_lib/serve-export';

export const CHAT_SESSIONS_PAGE_SIZE_DEFAULT = 100;
export const CHAT_SESSIONS_PAGE_SIZE_MAX = 500;

export const CHAT_SESSION_STATUSES = ['active', 'archived'] as const;

// Re-export the period preset surface so the page can parse search params
// without importing two modules.
export { resolveAdminPeriod, ADMIN_PERIOD_PRESETS };
export type { AdminPeriodPreset, ResolvedAdminPeriod };

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ChatSessionsOverviewFilters {
  period: ResolvedAdminPeriod;
  status?: ChatSessionStatus;
  clientId?: number;
  nameLike?: string;
  page: number;
  pageSize: number;
  /** S82 egress hook — see S81 loader for contract. */
  includeAllRows?: boolean;
  /** S82 egress hook — see S81 loader for contract. */
  skipKpis?: boolean;
}

export interface ChatSessionsOverviewKpis {
  totalSessions: number;
  distinctClientIdCount: number;
  distinctOwnerUserIdCount: number;
  byStatus: Record<ChatSessionStatus, number>;
}

export interface ChatSessionOwnerLabel {
  userId: number;
  email: string;
  name: string | null;
}

export interface ChatSessionClientLabel {
  clientId: number;
  name: string;
}

export interface ChatSessionsOverviewRow {
  session: ChatSession;
  owner: ChatSessionOwnerLabel | null;
  client: ChatSessionClientLabel | null;
  linkedInvocationsCount: number;
}

export interface ChatSessionsOverviewResult {
  filters: ChatSessionsOverviewFilters;
  kpis: ChatSessionsOverviewKpis;
  rows: ChatSessionsOverviewRow[];
  totalCount: number;
}

// ---------------------------------------------------------------------------
// Loader entry point
// ---------------------------------------------------------------------------

export async function loadChatSessionsOverview(
  filters: ChatSessionsOverviewFilters
): Promise<ChatSessionsOverviewResult> {
  const baseWhere = buildBaseWhere(filters);

  const [kpis, totalCount, pageRows] = await Promise.all([
    filters.skipKpis ? Promise.resolve(emptyChatSessionsKpis()) : computeKpis(baseWhere),
    countMatching(baseWhere),
    loadPageRows(baseWhere, filters.page, filters.pageSize, filters.includeAllRows ?? false),
  ]);

  const hydratedRows = await hydrateRowLabels(pageRows);

  return {
    filters,
    kpis,
    rows: hydratedRows,
    totalCount,
  };
}

function emptyChatSessionsKpis(): ChatSessionsOverviewKpis {
  return {
    totalSessions: 0,
    distinctClientIdCount: 0,
    distinctOwnerUserIdCount: 0,
    byStatus: { active: 0, archived: 0 },
  };
}

// ---------------------------------------------------------------------------
// WHERE clause assembly
// ---------------------------------------------------------------------------

type Cond = ReturnType<typeof eq> | ReturnType<typeof sql>;

function buildBaseWhere(filters: ChatSessionsOverviewFilters): Cond {
  // Period filter on lastMessageAt — schema-driven decision (dedicated index).
  // Sessions with NULL lastMessageAt are implicitly excluded by the gte/lt.
  const conds = [
    isNotNull(chatSessions.lastMessageAt),
    gte(chatSessions.lastMessageAt, filters.period.periodStart),
    lt(chatSessions.lastMessageAt, filters.period.periodEnd),
  ] as Cond[];

  if (filters.status) {
    conds.push(eq(chatSessions.status, filters.status));
  }
  if (filters.clientId !== undefined) {
    conds.push(eq(chatSessions.clientId, filters.clientId));
  }
  if (filters.nameLike) {
    conds.push(like(chatSessions.name, `%${filters.nameLike}%`));
  }

  return and(...conds) as Cond;
}

// ---------------------------------------------------------------------------
// KPIs
// ---------------------------------------------------------------------------

async function computeKpis(where: Cond): Promise<ChatSessionsOverviewKpis> {
  const [totalsRows, distinctsRows, byStatusRows] = await Promise.all([
    adminScopedQuery('admin.chat_sessions.kpis.totals', async () =>
      db
        .select({ totalSessions: sql<number>`COUNT(*)` })
        .from(chatSessions)
        .where(where)
    ),
    adminScopedQuery('admin.chat_sessions.kpis.distincts', async () =>
      db
        .select({
          distinctClientIdCount: sql<number>`COUNT(DISTINCT ${chatSessions.clientId})`,
          distinctOwnerUserIdCount: sql<number>`COUNT(DISTINCT ${chatSessions.ownerUserId})`,
        })
        .from(chatSessions)
        .where(where)
    ),
    adminScopedQuery('admin.chat_sessions.kpis.by_status', async () =>
      db
        .select({
          status: chatSessions.status,
          rowCount: sql<number>`COUNT(*)`,
        })
        .from(chatSessions)
        .where(where)
        .groupBy(chatSessions.status)
    ),
  ]);

  const totalsRow = totalsRows[0];
  const distinctsRow = distinctsRows[0];

  const byStatus: Record<ChatSessionStatus, number> = { active: 0, archived: 0 };
  for (const row of byStatusRows) {
    if (row.status === 'active' || row.status === 'archived') {
      byStatus[row.status] = Number(row.rowCount ?? 0);
    }
  }

  return {
    totalSessions: Number(totalsRow?.totalSessions ?? 0),
    distinctClientIdCount: Number(distinctsRow?.distinctClientIdCount ?? 0),
    distinctOwnerUserIdCount: Number(distinctsRow?.distinctOwnerUserIdCount ?? 0),
    byStatus,
  };
}

// ---------------------------------------------------------------------------
// Total count + page rows
// ---------------------------------------------------------------------------

async function countMatching(where: Cond): Promise<number> {
  const rows = await adminScopedQuery('admin.chat_sessions.count', async () =>
    db
      .select({ rowCount: sql<number>`COUNT(*)` })
      .from(chatSessions)
      .where(where)
  );
  return Number(rows[0]?.rowCount ?? 0);
}

async function loadPageRows(
  where: Cond,
  page: number,
  pageSize: number,
  includeAllRows: boolean
): Promise<ChatSession[]> {
  if (includeAllRows) {
    return adminScopedQuery('admin.chat_sessions.export_all_rows', async () =>
      db
        .select()
        .from(chatSessions)
        .where(where)
        .orderBy(desc(chatSessions.lastMessageAt), desc(chatSessions.id))
        .limit(EXPORT_MAX_ROWS + 1)
    );
  }
  const offset = (page - 1) * pageSize;
  return adminScopedQuery('admin.chat_sessions.page', async () =>
    db
      .select()
      .from(chatSessions)
      .where(where)
      .orderBy(desc(chatSessions.lastMessageAt), desc(chatSessions.id))
      .limit(pageSize)
      .offset(offset)
  );
}

// ---------------------------------------------------------------------------
// Row hydration — owner user + client + linked invocation count
// ---------------------------------------------------------------------------

async function hydrateRowLabels(sessions: ChatSession[]): Promise<ChatSessionsOverviewRow[]> {
  const ownerUserIds = new Set<number>();
  const clientIds = new Set<number>();
  const sessionIds = new Set<number>();

  for (const s of sessions) {
    if (s.ownerUserId !== null && s.ownerUserId !== undefined) {
      ownerUserIds.add(Number(s.ownerUserId));
    }
    if (s.clientId !== null && s.clientId !== undefined) {
      clientIds.add(Number(s.clientId));
    }
    sessionIds.add(Number(s.id));
  }

  const [userRows, clientRows, invocationCountRows] = await Promise.all([
    ownerUserIds.size > 0
      ? adminScopedQuery('admin.chat_sessions.hydrate.users', async () =>
          db
            .select({ id: users.id, email: users.email, name: users.name })
            .from(users)
            .where(inArray(users.id, Array.from(ownerUserIds)))
        )
      : Promise.resolve([] as Array<{ id: number; email: string; name: string | null }>),
    clientIds.size > 0
      ? adminScopedQuery('admin.chat_sessions.hydrate.clients', async () =>
          db
            .select({ id: clients.id, name: clients.name })
            .from(clients)
            .where(inArray(clients.id, Array.from(clientIds)))
        )
      : Promise.resolve([] as Array<{ id: number; name: string }>),
    sessionIds.size > 0
      ? adminScopedQuery('admin.chat_sessions.hydrate.linked_invocations', async () =>
          db
            .select({
              chatSessionId: agentInvocations.chatSessionId,
              rowCount: sql<number>`COUNT(*)`,
            })
            .from(agentInvocations)
            .where(inArray(agentInvocations.chatSessionId, Array.from(sessionIds)))
            .groupBy(agentInvocations.chatSessionId)
        )
      : Promise.resolve([] as Array<{ chatSessionId: number | null; rowCount: number }>),
  ]);

  const userMap = new Map<number, ChatSessionOwnerLabel>();
  for (const r of userRows) {
    userMap.set(Number(r.id), {
      userId: Number(r.id),
      email: r.email,
      name: r.name,
    });
  }
  const clientMap = new Map<number, ChatSessionClientLabel>();
  for (const r of clientRows) {
    clientMap.set(Number(r.id), {
      clientId: Number(r.id),
      name: r.name,
    });
  }
  const invocationCountMap = new Map<number, number>();
  for (const r of invocationCountRows) {
    if (r.chatSessionId !== null && r.chatSessionId !== undefined) {
      invocationCountMap.set(Number(r.chatSessionId), Number(r.rowCount ?? 0));
    }
  }

  return sessions.map((session) => {
    const ownerUserId =
      session.ownerUserId !== null && session.ownerUserId !== undefined
        ? Number(session.ownerUserId)
        : null;
    const clientId =
      session.clientId !== null && session.clientId !== undefined ? Number(session.clientId) : null;

    const owner = ownerUserId !== null ? (userMap.get(ownerUserId) ?? null) : null;
    const client = clientId !== null ? (clientMap.get(clientId) ?? null) : null;
    const linkedInvocationsCount = invocationCountMap.get(Number(session.id)) ?? 0;

    return { session, owner, client, linkedInvocationsCount };
  });
}
