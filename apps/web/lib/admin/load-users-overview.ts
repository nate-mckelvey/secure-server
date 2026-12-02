/**
 * apps/web/lib/admin/load-users-overview.ts
 *
 * P15-65f-admin-users / S84 — Server-side loader for the /admin/users admin
 * observability surface (EIGHTH admin observability surface).
 *
 * Clones S81 `load-agent-invocations-overview` structure verbatim with
 * surgical edits. Third surface (after S83 + S84 chat-sessions) that
 * inherits BOTH the S81 (browse) + S82 (CSV/JSON egress) canonical
 * templates from day one.
 *
 * Operationalizes ops debugging of "who has access to the portal + what's their
 * role + what direct-admin LLM calls have they made" — admins can now
 * browse users by URL filter instead of writing ad-hoc SQL.
 *
 * Why no new schema-adjacent helper:
 *   users writes go through Auth.js (drizzle adapter) + admin role-edit
 *   paths (S85+ when needed). This loader does pure reads. Schema-adjacent
 *   helpers stay at 8 (no new helper at S84).
 *
 * Period axis: createdAt (canonical convention; users has no special index
 * for either createdAt or deletedAt, so table-scan within a recent period
 * is fine at low user count).
 *
 * Soft-delete default:
 *   Default filter excludes soft-deleted rows (`deletedAt IS NULL`). The
 *   showDeleted toggle reveals them — useful for support / account-recovery
 *   debugging.
 *
 * Pure observability surface contract — ZERO Server Actions (per S84 Q4
 * pre-commit). User account state changes have auth blast radius; defer
 * mutation surfaces to S85+ Server Action surface IF a concrete admin
 * write-need emerges.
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
  isNull,
  isNotNull,
  like,
  lt,
  sql,
  userRole,
  type User,
  type UserRole,
} from '@client/db';
import { adminScopedQuery } from '@client/shared';

import {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  type AdminPeriodPreset,
  type ResolvedAdminPeriod,
} from './_lib/resolve-admin-period';
import { EXPORT_MAX_ROWS } from './_lib/serve-export';

export const USERS_PAGE_SIZE_DEFAULT = 100;
export const USERS_PAGE_SIZE_MAX = 500;

export const USER_ROLES = userRole;

/** Every users.role value, in display order. */
export const USER_ROLES_DISPLAY_ORDER = [
  'founder',
  'admin',
  'builder',
  'operator',
  'client_user',
] as const satisfies readonly UserRole[];

// Re-export the period preset surface so the page can parse search params
// without importing two modules.
export { resolveAdminPeriod, ADMIN_PERIOD_PRESETS };
export type { AdminPeriodPreset, ResolvedAdminPeriod };

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface UsersOverviewFilters {
  period: ResolvedAdminPeriod;
  role?: UserRole;
  emailLike?: string;
  /** When true the loader includes soft-deleted rows (deletedAt IS NOT NULL). */
  showDeleted?: boolean;
  page: number;
  pageSize: number;
  /** S82 egress hook. */
  includeAllRows?: boolean;
  /** S82 egress hook. */
  skipKpis?: boolean;
}

export interface UsersOverviewKpis {
  totalUsers: number;
  emailVerifiedCount: number;
  softDeletedCount: number;
  byRole: Record<UserRole, number>;
}

export interface UsersOverviewRow {
  user: User;
  chatSessionsCount: number;
  agentInvocationsCount: number;
}

export interface UsersOverviewResult {
  filters: UsersOverviewFilters;
  kpis: UsersOverviewKpis;
  rows: UsersOverviewRow[];
  totalCount: number;
}

// ---------------------------------------------------------------------------
// Loader entry point
// ---------------------------------------------------------------------------

export async function loadUsersOverview(
  filters: UsersOverviewFilters
): Promise<UsersOverviewResult> {
  const baseWhere = buildBaseWhere(filters);

  const [kpis, totalCount, pageRows] = await Promise.all([
    filters.skipKpis ? Promise.resolve(emptyUsersKpis()) : computeKpis(baseWhere),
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

function emptyUsersKpis(): UsersOverviewKpis {
  return {
    totalUsers: 0,
    emailVerifiedCount: 0,
    softDeletedCount: 0,
    byRole: {
      founder: 0,
      client_user: 0,
      operator: 0,
      admin: 0,
      builder: 0,
    },
  };
}

// ---------------------------------------------------------------------------
// WHERE clause assembly
// ---------------------------------------------------------------------------

type Cond = ReturnType<typeof eq> | ReturnType<typeof sql>;

function buildBaseWhere(filters: UsersOverviewFilters): Cond {
  const conds = [
    gte(users.createdAt, filters.period.periodStart),
    lt(users.createdAt, filters.period.periodEnd),
  ] as Cond[];

  if (!filters.showDeleted) {
    conds.push(isNull(users.deletedAt));
  }
  if (filters.role) {
    conds.push(eq(users.role, filters.role));
  }
  if (filters.emailLike) {
    conds.push(like(users.email, `%${filters.emailLike}%`));
  }

  return and(...conds) as Cond;
}

// ---------------------------------------------------------------------------
// KPIs
// ---------------------------------------------------------------------------

async function computeKpis(where: Cond): Promise<UsersOverviewKpis> {
  const [totalsRows, byRoleRows] = await Promise.all([
    adminScopedQuery('admin.users.kpis.totals', async () =>
      db
        .select({
          totalUsers: sql<number>`COUNT(*)`,
          emailVerifiedCount: sql<number>`SUM(CASE WHEN ${users.emailVerified} IS NOT NULL THEN 1 ELSE 0 END)`,
          softDeletedCount: sql<number>`SUM(CASE WHEN ${users.deletedAt} IS NOT NULL THEN 1 ELSE 0 END)`,
        })
        .from(users)
        .where(where)
    ),
    adminScopedQuery('admin.users.kpis.by_role', async () =>
      db
        .select({
          role: users.role,
          rowCount: sql<number>`COUNT(*)`,
        })
        .from(users)
        .where(where)
        .groupBy(users.role)
    ),
  ]);

  const totalsRow = totalsRows[0];

  const byRole = Object.fromEntries(USER_ROLES.map((r) => [r, 0])) as Record<UserRole, number>;
  for (const row of byRoleRows) {
    if (USER_ROLES.includes(row.role as UserRole)) {
      byRole[row.role as UserRole] = Number(row.rowCount ?? 0);
    }
  }

  return {
    totalUsers: Number(totalsRow?.totalUsers ?? 0),
    emailVerifiedCount: Number(totalsRow?.emailVerifiedCount ?? 0),
    softDeletedCount: Number(totalsRow?.softDeletedCount ?? 0),
    byRole,
  };
}

// ---------------------------------------------------------------------------
// Total count + page rows
// ---------------------------------------------------------------------------

async function countMatching(where: Cond): Promise<number> {
  const rows = await adminScopedQuery('admin.users.count', async () =>
    db
      .select({ rowCount: sql<number>`COUNT(*)` })
      .from(users)
      .where(where)
  );
  return Number(rows[0]?.rowCount ?? 0);
}

async function loadPageRows(
  where: Cond,
  page: number,
  pageSize: number,
  includeAllRows: boolean
): Promise<User[]> {
  if (includeAllRows) {
    return adminScopedQuery('admin.users.export_all_rows', async () =>
      db
        .select()
        .from(users)
        .where(where)
        .orderBy(desc(users.createdAt), desc(users.id))
        .limit(EXPORT_MAX_ROWS + 1)
    );
  }
  const offset = (page - 1) * pageSize;
  return adminScopedQuery('admin.users.page', async () =>
    db
      .select()
      .from(users)
      .where(where)
      .orderBy(desc(users.createdAt), desc(users.id))
      .limit(pageSize)
      .offset(offset)
  );
}

// ---------------------------------------------------------------------------
// Row hydration — chat_sessions + agent_invocations counts per user
// ---------------------------------------------------------------------------

async function hydrateRowLabels(userRows: User[]): Promise<UsersOverviewRow[]> {
  const userIds = new Set<number>();
  for (const u of userRows) userIds.add(Number(u.id));

  if (userIds.size === 0) {
    return userRows.map((user) => ({ user, chatSessionsCount: 0, agentInvocationsCount: 0 }));
  }

  const [chatSessionCountRows, invocationCountRows] = await Promise.all([
    adminScopedQuery('admin.users.hydrate.chat_sessions_count', async () =>
      db
        .select({
          ownerUserId: chatSessions.ownerUserId,
          rowCount: sql<number>`COUNT(*)`,
        })
        .from(chatSessions)
        .where(inArray(chatSessions.ownerUserId, Array.from(userIds)))
        .groupBy(chatSessions.ownerUserId)
    ),
    adminScopedQuery('admin.users.hydrate.agent_invocations_count', async () =>
      db
        .select({
          userId: agentInvocations.userId,
          rowCount: sql<number>`COUNT(*)`,
        })
        .from(agentInvocations)
        .where(
          and(
            isNotNull(agentInvocations.userId),
            inArray(agentInvocations.userId, Array.from(userIds))
          )
        )
        .groupBy(agentInvocations.userId)
    ),
  ]);

  const chatCountMap = new Map<number, number>();
  for (const r of chatSessionCountRows) {
    chatCountMap.set(Number(r.ownerUserId), Number(r.rowCount ?? 0));
  }
  const invCountMap = new Map<number, number>();
  for (const r of invocationCountRows) {
    if (r.userId !== null && r.userId !== undefined) {
      invCountMap.set(Number(r.userId), Number(r.rowCount ?? 0));
    }
  }

  return userRows.map((user) => ({
    user,
    chatSessionsCount: chatCountMap.get(Number(user.id)) ?? 0,
    agentInvocationsCount: invCountMap.get(Number(user.id)) ?? 0,
  }));
}
