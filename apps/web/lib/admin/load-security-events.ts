/**
 * apps/web/lib/admin/load-security-events.ts
 *
 * Server-side loader for /admin/security-events: a filtered, paginated
 * browse of the append-only `security_events` ledger written by
 * apps/web/lib/security-alerts.ts (sign-in failures and lockouts, 2FA
 * events, rate-limit breaches, unexpected auth errors).
 *
 * Filters: period (audit_log-style presets, [periodStart, periodEnd)
 * half-open on created_at), severity, and an event-type prefix
 * (e.g. `auth.credentials_` or `auth.2fa`). KPIs count the period by
 * severity, ignoring the severity filter so the cards always show the
 * whole picture.
 *
 * Payloads are rendered through the audit-log preview (truncated JSON) —
 * the writers never put passwords, hashes or emails in them.
 */

import { db, securityEvents, desc, and, gte, lt, like, eq, sql } from '@client/db';
import type { SecurityEvent, SecurityEventSeverity } from '@client/db';
import { adminScopedQuery } from '@client/shared';

import {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  type AdminPeriodPreset,
  type ResolvedAdminPeriod,
} from './_lib/resolve-admin-period';
import { buildPayloadPreview } from './load-audit-log-overview';

export const SECURITY_EVENTS_PAGE_SIZE = 100;

export const SECURITY_EVENT_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export const SEVERITY_FILTER_VALUES = ['all', ...SECURITY_EVENT_SEVERITIES] as const;
export type SeverityFilter = (typeof SEVERITY_FILTER_VALUES)[number];

export {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  type AdminPeriodPreset,
  type ResolvedAdminPeriod,
};

export interface SecurityEventsFilters {
  period: ResolvedAdminPeriod;
  severity: SeverityFilter;
  /** Prefix match on event_type; undefined = every type. */
  eventTypePrefix?: string;
  page: number;
}

export interface SecurityEventRow {
  event: SecurityEvent;
  payloadPreview: string;
}

export interface SecurityEventsResult {
  filters: SecurityEventsFilters;
  bySeverity: Record<SecurityEventSeverity, number>;
  totalCount: number;
  rows: SecurityEventRow[];
}

/** Escapes LIKE wildcards so a typed prefix matches literally. */
export function escapeLikePrefix(prefix: string): string {
  return `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

type Cond = ReturnType<typeof gte>;

export async function loadSecurityEvents(
  filters: SecurityEventsFilters
): Promise<SecurityEventsResult> {
  const periodConds: Cond[] = [
    gte(securityEvents.createdAt, filters.period.periodStart),
    lt(securityEvents.createdAt, filters.period.periodEnd),
  ];
  if (filters.eventTypePrefix) {
    periodConds.push(like(securityEvents.eventType, escapeLikePrefix(filters.eventTypePrefix)));
  }
  const rowConds =
    filters.severity === 'all'
      ? periodConds
      : [...periodConds, eq(securityEvents.severity, filters.severity)];

  const [severityRows, countRows, pageRows] = await Promise.all([
    adminScopedQuery('admin.security_events.kpis.by_severity', async () =>
      db
        .select({ severity: securityEvents.severity, rowCount: sql<number>`COUNT(*)` })
        .from(securityEvents)
        .where(and(...periodConds))
        .groupBy(securityEvents.severity)
    ),
    adminScopedQuery('admin.security_events.count', async () =>
      db
        .select({ rowCount: sql<number>`COUNT(*)` })
        .from(securityEvents)
        .where(and(...rowConds))
    ),
    adminScopedQuery('admin.security_events.page', async () =>
      db
        .select()
        .from(securityEvents)
        .where(and(...rowConds))
        .orderBy(desc(securityEvents.createdAt), desc(securityEvents.id))
        .limit(SECURITY_EVENTS_PAGE_SIZE)
        .offset((filters.page - 1) * SECURITY_EVENTS_PAGE_SIZE)
    ),
  ]);

  const bySeverity: Record<SecurityEventSeverity, number> = {
    low: 0,
    medium: 0,
    high: 0,
    critical: 0,
  };
  for (const row of severityRows) {
    bySeverity[row.severity] += Number(row.rowCount ?? 0);
  }

  return {
    filters,
    bySeverity,
    totalCount: Number(countRows[0]?.rowCount ?? 0),
    rows: pageRows.map((event) => ({
      event,
      payloadPreview: buildPayloadPreview(event.payloadJson),
    })),
  };
}
