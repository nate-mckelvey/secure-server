/**
 * apps/web/lib/admin/load-orchestrator-dlq.ts
 *
 * Server-side loader for the dead-letters tab of /admin/queues: every
 * background job that exhausted its BullMQ retries.
 *
 * Substrate:
 *   audit_log rows where actionType LIKE 'orchestrator.%.dead_letter' —
 *   written by each worker's <queue>-dlq handler (apps/worker/src/
 *   orchestrators/*-dlq.ts) on final failure. This loader is the only
 *   reader.
 *
 * Kind discrimination:
 *   `extractCascadeKindFromActionType` regex-extracts the middle segment of
 *   `orchestrator.<kind>.dead_letter` and matches it against CASCADE_KINDS
 *   (one per worker-consumed queue). Anything else — including rows left by
 *   the previous project's removed orchestrators — is 'unknown'; audit_log
 *   is append-only, so the loader must tolerate them.
 *
 * Drilldown URL derivation:
 *   Per kind + the audit row's targetType/targetId. Kinds with no
 *   per-target page link to the workflow page or render plain text.
 *
 * Filter semantics:
 *   - cascade_kind = 'all' | one of CASCADE_KINDS; 'all' uses the broad
 *     LIKE prefix, others narrow.
 *   - period uses audit_log.createdAt with [periodStart, periodEnd)
 *     half-open semantics.
 *   - idempotencyKey substring search uses JSON_EXTRACT + JSON_UNQUOTE +
 *     LIKE.
 *
 * includeAllRows + skipKpis serve the CSV/JSON egress at
 * /api/admin/queues/dead-letters/export/route.ts.
 *
 * Read-only: re-running a job goes through the original action (or the
 * Retry button on the live tab while the failed job is still in Redis).
 */

import { db, auditLog, desc, and, gte, lt, like, sql, type AuditLog } from '@client/db';
import { adminScopedQuery } from '@client/shared';

import {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  type AdminPeriodPreset,
  type ResolvedAdminPeriod,
} from './_lib/resolve-admin-period';
import { EXPORT_MAX_ROWS } from './_lib/serve-export';

export const DLQ_PAGE_SIZE_DEFAULT = 100;
export const DLQ_PAGE_SIZE_MAX = 500;

// Re-export the period preset surface so the page can parse search params
// without importing two modules.
export {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  type AdminPeriodPreset,
  type ResolvedAdminPeriod,
};

// ---------------------------------------------------------------------------
// Cascade-kind discrimination + drilldown URL derivation
// ---------------------------------------------------------------------------

export const CASCADE_KINDS = ['gdpr_erasure', 'cleanup_tokens'] as const;
export type CascadeKind = (typeof CASCADE_KINDS)[number];
export type CascadeKindOrUnknown = CascadeKind | 'unknown';

export const CASCADE_KIND_FILTER_VALUES = ['all', ...CASCADE_KINDS] as const;
export type CascadeKindFilter = (typeof CASCADE_KIND_FILTER_VALUES)[number];

const ACTION_TYPE_PATTERN = /^orchestrator\.([^.]+)\.dead_letter$/;

/**
 * Pure exported predicate for cascade-kind extraction. Direct unit tested.
 * Defensive 'unknown' fallback for malformed rows.
 */
export function extractCascadeKindFromActionType(actionType: string): CascadeKindOrUnknown {
  const m = ACTION_TYPE_PATTERN.exec(actionType);
  if (!m) return 'unknown';
  const kind = m[1];
  return (CASCADE_KINDS as readonly string[]).includes(kind!) ? (kind as CascadeKind) : 'unknown';
}

/**
 * Pure exported drilldown URL derivation. Returns null for unknown cascade
 * kinds or unknown targetType — rendered as plain text per S79 convention.
 */
export function deriveDrilldownUrl(
  cascadeKind: CascadeKindOrUnknown,
  targetType: string | null,
  targetId: number | null
): string | null {
  if (targetId === null) return null;
  switch (cascadeKind) {
    case 'gdpr_erasure':
      return targetType === 'user' ? `/admin/users/${targetId}` : null;
    case 'cleanup_tokens':
    case 'unknown':
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface OrchestratorDlqFilters {
  period: ResolvedAdminPeriod;
  cascadeKind: CascadeKindFilter;
  /** Substring search on payload.idempotencyKey (case-sensitive). */
  idempotencyKeySearch?: string;
  page: number;
  pageSize: number;
  /** S82 egress hook — see load-delivery-events-ledger for contract. */
  includeAllRows?: boolean;
  /** S82 egress hook — see load-delivery-events-ledger for contract. */
  skipKpis?: boolean;
}

export interface OrchestratorDlqKpis {
  totalDeadLetters: number;
  byCascadeKind: Record<CascadeKindOrUnknown, number>;
}

export interface OrchestratorDlqPayload {
  idempotencyKey?: string;
  attemptsMade?: number;
  lastError?: string;
  jobId?: string | null;
}

export interface OrchestratorDlqRow {
  /** Underlying audit_log row. */
  audit: AuditLog;
  /** Parsed payload_json (empty object on parse failure — defensive). */
  payload: OrchestratorDlqPayload;
  /** Cascade kind extracted from the actionType. */
  cascadeKind: CascadeKindOrUnknown;
  /** Drilldown URL — null for unknown cascade or unknown targetType. */
  drilldownUrl: string | null;
}

export interface OrchestratorDlqResult {
  filters: OrchestratorDlqFilters;
  kpis: OrchestratorDlqKpis;
  rows: OrchestratorDlqRow[];
  totalCount: number;
}

// ---------------------------------------------------------------------------
// Loader entry point
// ---------------------------------------------------------------------------

export async function loadOrchestratorDlq(
  filters: OrchestratorDlqFilters
): Promise<OrchestratorDlqResult> {
  const baseWhere = buildBaseWhere(filters);

  const [kpis, totalCount, pageRows] = await Promise.all([
    filters.skipKpis ? Promise.resolve(emptyKpis()) : computeKpis(baseWhere),
    countMatching(baseWhere),
    loadPageRows(baseWhere, filters.page, filters.pageSize, filters.includeAllRows ?? false),
  ]);

  const rows = pageRows.map(hydrateRow);

  return {
    filters,
    kpis,
    rows,
    totalCount,
  };
}

function emptyKindCounts(): Record<CascadeKindOrUnknown, number> {
  const counts = { unknown: 0 } as Record<CascadeKindOrUnknown, number>;
  for (const kind of CASCADE_KINDS) counts[kind] = 0;
  return counts;
}

function emptyKpis(): OrchestratorDlqKpis {
  return { totalDeadLetters: 0, byCascadeKind: emptyKindCounts() };
}

// ---------------------------------------------------------------------------
// WHERE clause assembly
// ---------------------------------------------------------------------------

type Cond = ReturnType<typeof and> | ReturnType<typeof sql>;

function buildBaseWhere(filters: OrchestratorDlqFilters): Cond {
  const conds = [
    gte(auditLog.createdAt, filters.period.periodStart),
    lt(auditLog.createdAt, filters.period.periodEnd),
  ] as Cond[];

  // cascade_kind filter narrows the LIKE prefix.
  if (filters.cascadeKind === 'all') {
    conds.push(like(auditLog.actionType, 'orchestrator.%.dead_letter'));
  } else {
    conds.push(like(auditLog.actionType, `orchestrator.${filters.cascadeKind}.dead_letter`));
  }

  // idempotencyKey substring search via JSON_EXTRACT + LIKE.
  if (filters.idempotencyKeySearch && filters.idempotencyKeySearch.trim() !== '') {
    const needle = `%${filters.idempotencyKeySearch.trim()}%`;
    conds.push(
      sql`JSON_UNQUOTE(JSON_EXTRACT(${auditLog.payloadJson}, '$.idempotencyKey')) LIKE ${needle}`
    );
  }

  return and(...conds) as Cond;
}

// ---------------------------------------------------------------------------
// KPIs
// ---------------------------------------------------------------------------

async function computeKpis(where: Cond): Promise<OrchestratorDlqKpis> {
  const rows = await adminScopedQuery('admin.orchestrator_dlq.kpis.by_cascade_kind', async () =>
    db
      .select({
        actionType: auditLog.actionType,
        rowCount: sql<number>`COUNT(*)`,
      })
      .from(auditLog)
      .where(where)
      .groupBy(auditLog.actionType)
  );

  const byCascadeKind = emptyKindCounts();
  let totalDeadLetters = 0;
  for (const row of rows) {
    const kind = extractCascadeKindFromActionType(row.actionType);
    const count = Number(row.rowCount ?? 0);
    byCascadeKind[kind] += count;
    totalDeadLetters += count;
  }

  return { totalDeadLetters, byCascadeKind };
}

// ---------------------------------------------------------------------------
// Total count + page rows
// ---------------------------------------------------------------------------

async function countMatching(where: Cond): Promise<number> {
  const rows = await adminScopedQuery('admin.orchestrator_dlq.count', async () =>
    db
      .select({ rowCount: sql<number>`COUNT(*)` })
      .from(auditLog)
      .where(where)
  );
  return Number(rows[0]?.rowCount ?? 0);
}

async function loadPageRows(
  where: Cond,
  page: number,
  pageSize: number,
  includeAllRows: boolean
): Promise<AuditLog[]> {
  if (includeAllRows) {
    return adminScopedQuery('admin.orchestrator_dlq.export_all_rows', async () =>
      db
        .select()
        .from(auditLog)
        .where(where)
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(EXPORT_MAX_ROWS + 1)
    );
  }
  const offset = (page - 1) * pageSize;
  return adminScopedQuery('admin.orchestrator_dlq.page', async () =>
    db
      .select()
      .from(auditLog)
      .where(where)
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(pageSize)
      .offset(offset)
  );
}

// ---------------------------------------------------------------------------
// Row hydration
// ---------------------------------------------------------------------------

function hydrateRow(row: AuditLog): OrchestratorDlqRow {
  const payload = safeParsePayload(row.payloadJson);
  const cascadeKind = extractCascadeKindFromActionType(row.actionType);
  const drilldownUrl = deriveDrilldownUrl(
    cascadeKind,
    row.targetType,
    row.targetId !== null ? Number(row.targetId) : null
  );
  return { audit: row, payload, cascadeKind, drilldownUrl };
}

function safeParsePayload(payloadJson: unknown): OrchestratorDlqPayload {
  if (payloadJson === null || payloadJson === undefined) return {};
  // MySQL JSON column comes back as parsed object via mysql2 — no JSON.parse
  // needed in the happy path. Defensive: handle string too.
  if (typeof payloadJson === 'string') {
    try {
      const parsed = JSON.parse(payloadJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as OrchestratorDlqPayload;
      }
      return {};
    } catch {
      return {};
    }
  }
  if (typeof payloadJson === 'object' && !Array.isArray(payloadJson)) {
    return payloadJson as OrchestratorDlqPayload;
  }
  return {};
}
