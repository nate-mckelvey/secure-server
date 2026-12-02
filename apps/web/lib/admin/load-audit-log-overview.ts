/**
 * apps/web/lib/admin/load-audit-log-overview.ts
 *
 * S144 Path BU — Server-side loader for the /admin/audit-log admin
 * observability surface. 17th admin observability surface; FIRST admin
 * surface providing forever-historical browsing of the audit_log table
 * (companion to /admin/scheduler-crons + /admin/queues (dead letters) + /admin/
 * blog-archive, all of which carry dormant `/admin/audit-log` drilldowns
 * that this surface activates).
 *
 * Substrate: audit_log table (per-row append history; multiple writers).
 * Pure observability — NO Server Actions. The redaction state per row is
 * driven by the daily-audit-log-redaction cron (S144); admin only reads.
 *
 * Pattern: clones load-orchestrator-dlq.ts (S92) shape verbatim. The new
 * pattern elements here are:
 *   - Per-row `isRedacted` flag (redacted_at IS NOT NULL)
 *   - `redactedFilter` ∈ {all, only_redacted, only_unredacted} (Q4 sign-off)
 *   - `actionTypePrefixFilter` substring match on action_type
 *   - `actorUserIdFilter` numeric narrow
 *   - `targetTypeFilter` substring narrow
 *
 * Per the S82 codification: PURE OBSERVABILITY SURFACE — ZERO Server Actions.
 *
 * Per the S81 codification "dormant-drilldown bundling rule": this surface's
 * landing closes the dormant drilldowns at:
 *   - apps/web/app/admin/blog-archive/page.tsx:78-80 (the /admin/audit-log
 *     companion link)
 *   - apps/web/lib/admin/load-scheduler-cron-state.ts:55 (the "drilling
 *     deeper inspect /admin/audit-log" mini-feed comment)
 */

import { adminScopedQuery } from '@client/shared';
import {
  and,
  auditLog,
  count,
  db,
  desc,
  eq,
  gte,
  isNotNull,
  isNull,
  like,
  lt,
  type AuditLog,
  type sql,
} from '@client/db';

import {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  type AdminPeriodPreset,
  type ResolvedAdminPeriod,
} from './_lib/resolve-admin-period';
import { EXPORT_MAX_ROWS } from './_lib/serve-export';

export const AUDIT_LOG_PAGE_SIZE_DEFAULT = 100;
export const AUDIT_LOG_PAGE_SIZE_MAX = 500;

/** Display-truncation budget for payload_json + audit_reason previews. */
export const AUDIT_LOG_DISPLAY_TRUNCATE_CHARS = 200;

/** Days kept before a row is past-window. Mirrors the cron constant. */
export const REDACTION_WINDOW_DAYS = 30;

export const REDACTED_FILTER_VALUES = ['all', 'only_redacted', 'only_unredacted'] as const;
export type RedactedFilter = (typeof REDACTED_FILTER_VALUES)[number];

// Re-export period helpers so the page can parse search params without
// pulling two modules.
export {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  type AdminPeriodPreset,
  type ResolvedAdminPeriod,
};

export interface AuditLogOverviewFilters {
  period: ResolvedAdminPeriod;
  /** action_type LIKE 'prefix%' when set; defensively trim()ed at parse time. */
  actionTypePrefix?: string;
  /** Narrow to rows with exact actor_user_id (when set). */
  actorUserId?: number;
  /** Narrow to rows with exact target_type (when set). */
  targetType?: string;
  /** Toggle for the redacted-state slice. */
  redactedFilter: RedactedFilter;
  page: number;
  pageSize: number;
  /** S82 egress hook (export all rows; skip LIMIT/OFFSET). */
  includeAllRows?: boolean;
  /** S82 egress hook (skip KPI queries; irrelevant to export). */
  skipKpis?: boolean;
  /**
   * Injectable clock for testability + for the "past-window unredacted"
   * KPI's cutoff math.
   */
  now?: Date;
}

export interface AuditLogOverviewKpis {
  /** Total rows matching period + non-redacted-state filters. */
  totalRows: number;
  /** Rows in period with redacted_at IS NOT NULL. */
  redactedCount: number;
  /** Rows in period past the 30-day window with redacted_at IS NULL (BACKLOG). */
  unredactedPastWindowCount: number;
}

export interface AuditLogOverviewRow {
  audit: AuditLog;
  /** redacted_at IS NOT NULL. */
  isRedacted: boolean;
  /** Display-truncated payload_json preview. */
  payloadPreview: string;
  /** Display-truncated audit_reason preview. */
  auditReasonPreview: string;
}

export interface AuditLogOverviewResult {
  filters: AuditLogOverviewFilters;
  kpis: AuditLogOverviewKpis;
  rows: AuditLogOverviewRow[];
  totalCount: number;
}

// ---------------------------------------------------------------------------
// Pure exports — direct unit tested
// ---------------------------------------------------------------------------

/**
 * Display-side payload preview. Truncated to AUDIT_LOG_DISPLAY_TRUNCATE_CHARS
 * + (truncated) marker. Defense-in-depth against accidental secret echo in
 * the rendered HTML (KEY-MATERIAL-LOGGING-STYLE codified S106 + reinforced
 * through S143).
 */
export function buildPayloadPreview(payloadJson: unknown): string {
  if (payloadJson === null || payloadJson === undefined) return '';
  let serialized: string;
  if (typeof payloadJson === 'string') {
    serialized = payloadJson;
  } else {
    try {
      serialized = JSON.stringify(payloadJson);
    } catch {
      return '';
    }
  }
  if (serialized.length <= AUDIT_LOG_DISPLAY_TRUNCATE_CHARS) return serialized;
  return `${serialized.slice(0, AUDIT_LOG_DISPLAY_TRUNCATE_CHARS)}… (truncated)`;
}

export function buildAuditReasonPreview(auditReason: string | null): string {
  if (auditReason === null || auditReason === undefined) return '';
  if (auditReason.length <= AUDIT_LOG_DISPLAY_TRUNCATE_CHARS) return auditReason;
  return `${auditReason.slice(0, AUDIT_LOG_DISPLAY_TRUNCATE_CHARS)}… (truncated)`;
}

/** Pure: cutoff for the past-window-unredacted KPI. */
export function computePastWindowCutoff(now: Date): Date {
  return new Date(now.getTime() - REDACTION_WINDOW_DAYS * 24 * 60 * 60 * 1000);
}

// ---------------------------------------------------------------------------
// WHERE clause assembly
// ---------------------------------------------------------------------------

type Cond = ReturnType<typeof and> | ReturnType<typeof sql>;

function buildBaseWhere(filters: AuditLogOverviewFilters): Cond {
  const conds: Cond[] = [
    gte(auditLog.createdAt, filters.period.periodStart),
    lt(auditLog.createdAt, filters.period.periodEnd),
  ];

  if (filters.actionTypePrefix && filters.actionTypePrefix.trim() !== '') {
    const needle = `${filters.actionTypePrefix.trim()}%`;
    conds.push(like(auditLog.actionType, needle));
  }
  if (filters.actorUserId !== undefined) {
    conds.push(eq(auditLog.actorUserId, filters.actorUserId));
  }
  if (filters.targetType && filters.targetType.trim() !== '') {
    conds.push(eq(auditLog.targetType, filters.targetType.trim()));
  }

  if (filters.redactedFilter === 'only_redacted') {
    conds.push(isNotNull(auditLog.redactedAt));
  } else if (filters.redactedFilter === 'only_unredacted') {
    conds.push(isNull(auditLog.redactedAt));
  }

  return and(...conds) as Cond;
}

// ---------------------------------------------------------------------------
// KPIs
// ---------------------------------------------------------------------------

function emptyKpis(): AuditLogOverviewKpis {
  return { totalRows: 0, redactedCount: 0, unredactedPastWindowCount: 0 };
}

async function computeKpis(
  filters: AuditLogOverviewFilters,
  baseWhere: Cond
): Promise<AuditLogOverviewKpis> {
  const now = filters.now ?? new Date();
  const pastCutoff = computePastWindowCutoff(now);

  // Total rows (post-filters). The base `where` already includes the
  // redacted-state filter; for the redacted/unredacted-only views the
  // KPIs reflect that slice.
  const [totalRow, redactedRow, unredactedPastRow] = await Promise.all([
    adminScopedQuery('admin.audit_log.kpis.total_rows', async () =>
      db.select({ value: count() }).from(auditLog).where(baseWhere)
    ),
    adminScopedQuery('admin.audit_log.kpis.redacted_count', async () =>
      db
        .select({ value: count() })
        .from(auditLog)
        .where(and(baseWhere, isNotNull(auditLog.redactedAt)))
    ),
    adminScopedQuery('admin.audit_log.kpis.unredacted_past_window', async () =>
      db
        .select({ value: count() })
        .from(auditLog)
        .where(and(baseWhere, isNull(auditLog.redactedAt), lt(auditLog.createdAt, pastCutoff)))
    ),
  ]);

  return {
    totalRows: Number(totalRow[0]?.value ?? 0),
    redactedCount: Number(redactedRow[0]?.value ?? 0),
    unredactedPastWindowCount: Number(unredactedPastRow[0]?.value ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Total count + page rows
// ---------------------------------------------------------------------------

async function countMatching(where: Cond): Promise<number> {
  const rows = await adminScopedQuery('admin.audit_log.count', async () =>
    db.select({ value: count() }).from(auditLog).where(where)
  );
  return Number(rows[0]?.value ?? 0);
}

async function loadPageRows(
  where: Cond,
  page: number,
  pageSize: number,
  includeAllRows: boolean
): Promise<AuditLog[]> {
  if (includeAllRows) {
    return adminScopedQuery('admin.audit_log.export_all_rows', async () =>
      db
        .select()
        .from(auditLog)
        .where(where)
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(EXPORT_MAX_ROWS + 1)
    );
  }
  const offset = (page - 1) * pageSize;
  return adminScopedQuery('admin.audit_log.page', async () =>
    db
      .select()
      .from(auditLog)
      .where(where)
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(pageSize)
      .offset(offset)
  );
}

function hydrateRow(row: AuditLog): AuditLogOverviewRow {
  return {
    audit: row,
    isRedacted: row.redactedAt !== null,
    payloadPreview: buildPayloadPreview(row.payloadJson),
    auditReasonPreview: buildAuditReasonPreview(row.auditReason),
  };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function loadAuditLogOverview(
  filters: AuditLogOverviewFilters
): Promise<AuditLogOverviewResult> {
  const baseWhere = buildBaseWhere(filters);

  const [kpis, totalCount, pageRows] = await Promise.all([
    filters.skipKpis ? Promise.resolve(emptyKpis()) : computeKpis(filters, baseWhere),
    countMatching(baseWhere),
    loadPageRows(baseWhere, filters.page, filters.pageSize, filters.includeAllRows ?? false),
  ]);

  const rows = pageRows.map(hydrateRow);

  return { filters, kpis, rows, totalCount };
}
