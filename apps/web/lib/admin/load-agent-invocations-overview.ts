/**
 * apps/web/lib/admin/load-agent-invocations-overview.ts
 *
 * P15-65f-admin-agent-invocations / S81 — Server-side loader for the
 * /admin/agent-invocations admin observability surface. Single route. Pure
 * read-only browse over `agent_invocations` with KPIs + filters + paginated
 * table.
 *
 * Clones S79's load-delivery-events-ledger structure verbatim (S77 + S78 +
 * S79 + S80 canonical admin template; 4th consumer of `resolveAdminPeriod`).
 *
 * Operationalizes ops debugging of "which DevJock agent call cost the most
 * this month" / "trace this brand-OS validation run's 7 sub-agent calls" —
 * admins can now browse the cost ledger by URL filter instead of writing
 * ad-hoc SQL.
 *
 * Why no new schema-adjacent helper:
 *   This loader's product IS the query. agent_invocations writes happen at
 *   the chat ledger write in `apps/web/app/chat/actions.ts`; this loader
 *   does pure reads. Schema-adjacent helpers stay at 8 (no new helper at S81).
 *
 * Outcome semantics (R2 recon resolution):
 *   `agent_invocations` has NO stored outcome column. The schema carries
 *   only `errorMessage` (text, nullable). Outcome derived:
 *     - errorMessage IS NULL    → 'ok'
 *     - errorMessage IS NOT NULL → 'error'
 *   There is NO row-level 'dormant' signal — dormant calls don't write a
 *   row (the recorder returns early without insertion when DevJock is
 *   dormant; S63 dormancy contract). The pure `deriveInvocationOutcome`
 *   predicate below is exported for direct unit testing (mirrors S79's
 *   `isEventFailed` pattern).
 *
 * Polymorphic parent FK (canonical priority order):
 *   chat_session > user.
 *   The writers enforce mutual exclusion at the application layer (no DB
 *   CHECK constraint). Loader renders the first non-null FK per the
 *   priority order; admin drilldown URL pre-computed when an admin page
 *   exists for that parent type.
 *
 * Period semantics (mirrors S78 + S79):
 *   Filter by `started_at >= periodStart AND started_at < periodEnd`
 *   (half-open).
 */

import {
  db,
  agentInvocations,
  chatSessions,
  users,
  eq,
  and,
  desc,
  gte,
  inArray,
  isNotNull,
  lt,
  sql,
  type AgentInvocation,
} from '@client/db';
import { adminScopedQuery } from '@client/shared';

import {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  type AdminPeriodPreset,
  type ResolvedAdminPeriod,
} from './_lib/resolve-admin-period';
import { EXPORT_MAX_ROWS } from './_lib/serve-export';

export const INVOCATIONS_PAGE_SIZE_DEFAULT = 100;
export const INVOCATIONS_PAGE_SIZE_MAX = 500;

export const INVOCATION_PARENT_TYPES = ['chat_session', 'user'] as const;
export type InvocationParentType = (typeof INVOCATION_PARENT_TYPES)[number];

export const INVOCATION_OUTCOMES = ['ok', 'error'] as const;
export type InvocationOutcome = (typeof INVOCATION_OUTCOMES)[number];

export const INVOCATION_BY_AGENT_TOP_N = 10;

// Re-export the period preset surface so the page can parse search params
// without importing two modules.
export { resolveAdminPeriod, ADMIN_PERIOD_PRESETS };
export type { AdminPeriodPreset, ResolvedAdminPeriod };

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface AgentInvocationsOverviewFilters {
  period: ResolvedAdminPeriod;
  agentId?: string;
  parentType?: InvocationParentType;
  parentId?: number;
  errorOnly?: boolean;
  model?: string;
  page: number;
  pageSize: number;
  /**
   * S82 egress hook. When true the loader skips LIMIT/OFFSET pagination
   * and uses `LIMIT EXPORT_MAX_ROWS + 1` instead so the route handler can
   * detect over-cap via row count > EXPORT_MAX_ROWS. Backwards-compat:
   * undefined → existing pagination behavior unchanged.
   */
  includeAllRows?: boolean;
  /**
   * S82 egress hook. When true the loader returns zeroed KPI structures
   * (skips the 4 parallel KPI queries — irrelevant to export). Used by
   * the route handler.
   */
  skipKpis?: boolean;
}

export interface AgentInvocationsByAgentSlice {
  agentId: string;
  rowCount: number;
  totalCostUsd: number;
}

export interface AgentInvocationsOverviewKpis {
  totalInvocations: number;
  totalCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  errorCount: number;
  /** Top-N (default 10) agent slugs by row count in the period. */
  byAgent: AgentInvocationsByAgentSlice[];
  /** Total distinct agent ids in the period (for the "and N more" footer). */
  distinctAgentIdCount: number;
  /** Counts per parent FK type (mutually exclusive in practice — writer-enforced). */
  byParentType: Record<InvocationParentType, number>;
}

export interface InvocationParentLabel {
  display: string;
  parentType: InvocationParentType | null;
  parentId: number | null;
  /** Pre-computed admin drilldown URL (null when no admin page exists for this parent type). */
  drilldownUrl: string | null;
}

export interface AgentInvocationsOverviewRow {
  invocation: AgentInvocation;
  parent: InvocationParentLabel;
  outcome: InvocationOutcome;
  durationMs: number | null;
}

export interface AgentInvocationsOverviewResult {
  filters: AgentInvocationsOverviewFilters;
  kpis: AgentInvocationsOverviewKpis;
  rows: AgentInvocationsOverviewRow[];
  totalCount: number;
}

// ---------------------------------------------------------------------------
// Loader entry point
// ---------------------------------------------------------------------------

export async function loadAgentInvocationsOverview(
  filters: AgentInvocationsOverviewFilters
): Promise<AgentInvocationsOverviewResult> {
  const baseWhere = buildBaseWhere(filters);

  const [kpis, totalCount, pageRows] = await Promise.all([
    filters.skipKpis ? Promise.resolve(emptyInvocationsKpis()) : computeKpis(baseWhere),
    countMatching(baseWhere),
    loadPageRows(baseWhere, filters.page, filters.pageSize, filters.includeAllRows ?? false),
  ]);

  const rowsWithLabels = await hydrateRowLabels(pageRows);

  return {
    filters,
    kpis,
    rows: rowsWithLabels,
    totalCount,
  };
}

function emptyInvocationsKpis(): AgentInvocationsOverviewKpis {
  return {
    totalInvocations: 0,
    totalCostUsd: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    errorCount: 0,
    byAgent: [],
    distinctAgentIdCount: 0,
    byParentType: {
      chat_session: 0,
      user: 0,
    },
  };
}

// ---------------------------------------------------------------------------
// WHERE clause assembly
// ---------------------------------------------------------------------------

type Cond = ReturnType<typeof eq> | ReturnType<typeof sql>;

function buildBaseWhere(filters: AgentInvocationsOverviewFilters): Cond {
  const conds = [
    gte(agentInvocations.startedAt, filters.period.periodStart),
    lt(agentInvocations.startedAt, filters.period.periodEnd),
  ] as Cond[];

  if (filters.agentId) {
    conds.push(eq(agentInvocations.agentId, filters.agentId));
  }
  if (filters.model) {
    conds.push(eq(agentInvocations.model, filters.model));
  }
  if (filters.errorOnly) {
    conds.push(isNotNull(agentInvocations.errorMessage));
  }
  if (filters.parentType) {
    const parentCol = parentColumnFor(filters.parentType);
    if (filters.parentId !== undefined) {
      conds.push(eq(parentCol, filters.parentId));
    } else {
      conds.push(isNotNull(parentCol));
    }
  }

  return and(...conds) as Cond;
}

function parentColumnFor(parentType: InvocationParentType) {
  switch (parentType) {
    case 'chat_session':
      return agentInvocations.chatSessionId;
    case 'user':
      return agentInvocations.userId;
  }
}

// ---------------------------------------------------------------------------
// KPIs
// ---------------------------------------------------------------------------

async function computeKpis(where: Cond): Promise<AgentInvocationsOverviewKpis> {
  const [byAgentRaw, totals, errorCount, byParentType] = await Promise.all([
    adminScopedQuery('admin.agent_invocations.kpis.by_agent', async () =>
      db
        .select({
          agentId: agentInvocations.agentId,
          rowCount: sql<number>`COUNT(*)`,
          totalCostUsd: sql<string>`COALESCE(SUM(${agentInvocations.costUsd}), 0)`,
        })
        .from(agentInvocations)
        .where(where)
        .groupBy(agentInvocations.agentId)
        .orderBy(desc(sql<number>`COUNT(*)`))
    ),
    adminScopedQuery('admin.agent_invocations.kpis.totals', async () =>
      db
        .select({
          totalInvocations: sql<number>`COUNT(*)`,
          totalCostUsd: sql<string>`COALESCE(SUM(${agentInvocations.costUsd}), 0)`,
          totalInputTokens: sql<number>`COALESCE(SUM(${agentInvocations.inputTokens}), 0)`,
          totalOutputTokens: sql<number>`COALESCE(SUM(${agentInvocations.outputTokens}), 0)`,
        })
        .from(agentInvocations)
        .where(where)
    ),
    adminScopedQuery('admin.agent_invocations.kpis.error_count', async () =>
      db
        .select({
          errorCount: sql<number>`SUM(CASE WHEN ${agentInvocations.errorMessage} IS NOT NULL THEN 1 ELSE 0 END)`,
        })
        .from(agentInvocations)
        .where(where)
    ),
    adminScopedQuery('admin.agent_invocations.kpis.by_parent_type', async () =>
      db
        .select({
          chatSessionCount: sql<number>`SUM(CASE WHEN ${agentInvocations.chatSessionId} IS NOT NULL THEN 1 ELSE 0 END)`,
          userCount: sql<number>`SUM(CASE WHEN ${agentInvocations.userId} IS NOT NULL THEN 1 ELSE 0 END)`,
        })
        .from(agentInvocations)
        .where(where)
    ),
  ]);

  const byAgentAll: AgentInvocationsByAgentSlice[] = byAgentRaw.map((row) => ({
    agentId: String(row.agentId),
    rowCount: Number(row.rowCount ?? 0),
    totalCostUsd: Number(row.totalCostUsd ?? 0),
  }));
  const byAgent = byAgentAll.slice(0, INVOCATION_BY_AGENT_TOP_N);
  const distinctAgentIdCount = byAgentAll.length;

  const totalsRow = totals[0];
  const errorRow = errorCount[0];
  const parentRow = byParentType[0];

  const byParentTypeMap: Record<InvocationParentType, number> = {
    chat_session: Number(parentRow?.chatSessionCount ?? 0),
    user: Number(parentRow?.userCount ?? 0),
  };

  return {
    totalInvocations: Number(totalsRow?.totalInvocations ?? 0),
    totalCostUsd: Number(totalsRow?.totalCostUsd ?? 0),
    totalInputTokens: Number(totalsRow?.totalInputTokens ?? 0),
    totalOutputTokens: Number(totalsRow?.totalOutputTokens ?? 0),
    errorCount: Number(errorRow?.errorCount ?? 0),
    byAgent,
    distinctAgentIdCount,
    byParentType: byParentTypeMap,
  };
}

// ---------------------------------------------------------------------------
// Total count + page rows
// ---------------------------------------------------------------------------

async function countMatching(where: Cond): Promise<number> {
  const rows = await adminScopedQuery('admin.agent_invocations.count', async () =>
    db
      .select({ rowCount: sql<number>`COUNT(*)` })
      .from(agentInvocations)
      .where(where)
  );
  return Number(rows[0]?.rowCount ?? 0);
}

async function loadPageRows(
  where: Cond,
  page: number,
  pageSize: number,
  includeAllRows: boolean
): Promise<AgentInvocation[]> {
  if (includeAllRows) {
    return adminScopedQuery('admin.agent_invocations.export_all_rows', async () =>
      db
        .select()
        .from(agentInvocations)
        .where(where)
        .orderBy(desc(agentInvocations.startedAt), desc(agentInvocations.id))
        .limit(EXPORT_MAX_ROWS + 1)
    );
  }
  const offset = (page - 1) * pageSize;
  return adminScopedQuery('admin.agent_invocations.page', async () =>
    db
      .select()
      .from(agentInvocations)
      .where(where)
      .orderBy(desc(agentInvocations.startedAt), desc(agentInvocations.id))
      .limit(pageSize)
      .offset(offset)
  );
}

// ---------------------------------------------------------------------------
// Row hydration — polymorphic parent FK label resolution
// ---------------------------------------------------------------------------

async function hydrateRowLabels(
  invocations: AgentInvocation[]
): Promise<AgentInvocationsOverviewRow[]> {
  const chatSessionIds = new Set<number>();
  const userIds = new Set<number>();

  for (const inv of invocations) {
    const resolved = resolveParentRef(inv);
    if (!resolved) continue;
    switch (resolved.parentType) {
      case 'chat_session':
        chatSessionIds.add(resolved.parentId);
        break;
      case 'user':
        userIds.add(resolved.parentId);
        break;
    }
  }

  const [chatRows, userRows] = await Promise.all([
    chatSessionIds.size > 0
      ? adminScopedQuery('admin.agent_invocations.hydrate.chat_sessions', async () =>
          db
            .select({ id: chatSessions.id, name: chatSessions.name })
            .from(chatSessions)
            .where(inArray(chatSessions.id, Array.from(chatSessionIds)))
        )
      : Promise.resolve([] as Array<{ id: number; name: string }>),
    userIds.size > 0
      ? adminScopedQuery('admin.agent_invocations.hydrate.users', async () =>
          db
            .select({ id: users.id, email: users.email, name: users.name })
            .from(users)
            .where(inArray(users.id, Array.from(userIds)))
        )
      : Promise.resolve([] as Array<{ id: number; email: string; name: string | null }>),
  ]);

  const chatMap = new Map<number, string>();
  for (const r of chatRows) chatMap.set(Number(r.id), r.name);
  const userMap = new Map<number, string>();
  for (const r of userRows) userMap.set(Number(r.id), r.email ?? r.name ?? `user#${r.id}`);

  return invocations.map((invocation) => {
    const resolved = resolveParentRef(invocation);
    const parent = buildParentLabel(resolved, {
      chatMap,
      userMap,
    });
    const outcome = deriveInvocationOutcome(invocation);
    const durationMs =
      invocation.completedAt && invocation.startedAt
        ? invocation.completedAt.getTime() - invocation.startedAt.getTime()
        : null;
    return { invocation, parent, outcome, durationMs };
  });
}

interface ResolvedParentRef {
  parentType: InvocationParentType;
  parentId: number;
}

/**
 * Pure exported helper. Returns the canonical parent reference for an
 * invocation row per the priority order:
 *   chat_session > user.
 * Returns null when ALL FKs are null (orphaned — should never happen at
 * write time but the loader stays defensive).
 */
export function resolveParentRef(
  inv: Pick<AgentInvocation, 'chatSessionId' | 'userId'>
): ResolvedParentRef | null {
  if (inv.chatSessionId !== null && inv.chatSessionId !== undefined) {
    return { parentType: 'chat_session', parentId: Number(inv.chatSessionId) };
  }
  if (inv.userId !== null && inv.userId !== undefined) {
    return { parentType: 'user', parentId: Number(inv.userId) };
  }
  return null;
}

interface ParentHydrationMaps {
  chatMap: Map<number, string>;
  userMap: Map<number, string>;
}

function buildParentLabel(
  resolved: ResolvedParentRef | null,
  maps: ParentHydrationMaps
): InvocationParentLabel {
  if (!resolved) {
    return { display: '(orphaned)', parentType: null, parentId: null, drilldownUrl: null };
  }
  switch (resolved.parentType) {
    case 'chat_session': {
      const name = maps.chatMap.get(resolved.parentId);
      return {
        display: name
          ? `chat_session#${resolved.parentId} (${name})`
          : `chat_session#${resolved.parentId}`,
        parentType: 'chat_session',
        parentId: resolved.parentId,
        drilldownUrl: `/admin/chat-sessions/${resolved.parentId}`,
      };
    }
    case 'user': {
      const display = maps.userMap.get(resolved.parentId);
      return {
        display: display ? `user#${resolved.parentId} (${display})` : `user#${resolved.parentId}`,
        parentType: 'user',
        parentId: resolved.parentId,
        drilldownUrl: `/admin/users/${resolved.parentId}`,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for direct unit testing)
// ---------------------------------------------------------------------------

/**
 * Pure predicate exported for direct unit testing. R2 codification: the
 * agent_invocations schema has NO outcome column; outcome is derived from
 * errorMessage presence.
 */
export function deriveInvocationOutcome(
  inv: Pick<AgentInvocation, 'errorMessage'>
): InvocationOutcome {
  return inv.errorMessage === null || inv.errorMessage === undefined ? 'ok' : 'error';
}

/**
 * Map a Claude model id to an abbreviated form for table display.
 *   claude-haiku-4-5-20251001 → haiku-4.5
 *   claude-sonnet-4-6         → sonnet-4.6
 *   claude-opus-4-7           → opus-4.7
 * Anything else returns the input unchanged (defensive fallback). Pure +
 * exported for direct unit testing.
 */
export function abbreviateModelId(model: string): string {
  const m = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)/.exec(model);
  if (!m) return model;
  const [, kind, major, minor] = m;
  return `${kind}-${major}.${minor}`;
}
