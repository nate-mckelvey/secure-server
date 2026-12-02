/**
 * /admin/audit-log page integration tests (S144 Path BU).
 *
 * Exercises the loader's filter + KPI math against a real throwaway DB.
 * The Server Component page itself is not exercised directly (founder
 * auth + Server-Component rendering needs harness machinery beyond the
 * loader test). Loader behavior IS the contract; the page is a thin
 * declarative wrapper over the loader output (S133/S140/S143 precedent).
 *
 * Coverage (5 tests):
 *   1. redactedFilter='all' includes both redacted + unredacted rows
 *   2. redactedFilter='only_redacted' excludes unredacted
 *   3. redactedFilter='only_unredacted' excludes redacted
 *   4. unredactedPastWindowCount KPI counts only past-30d rows with redacted_at IS NULL
 *   5. action_type prefix + actorUserId filters narrow the result set
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  db,
  setupIntegrationTestDb,
  insertSyntheticAuditLogRow,
  sql,
  type IntegrationTestDb,
} from '@client/db';

import { loadAuditLogOverview, resolveAdminPeriod } from '@/lib/admin/load-audit-log-overview';

let harness: IntegrationTestDb;

const NOW = new Date('2026-05-22T16:00:00.000Z');
const PAST_RECENT = new Date('2026-05-15T12:00:00.000Z'); // ~1 week ago
const PAST_OLD = new Date('2026-01-10T12:00:00.000Z'); // ~4 months ago (past 30d window)

beforeAll(async () => {
  harness = await setupIntegrationTestDb('admin-audit-log-page');
});

afterAll(async () => {
  await harness.cleanup();
});

beforeEach(async () => {
  await db.execute(sql`DELETE FROM audit_log`);
});

function baseFilters() {
  // Use trailing_year so all our PAST_OLD rows fit in the period.
  const period = resolveAdminPeriod('trailing_year', undefined, undefined, NOW);
  return {
    period,
    redactedFilter: 'all' as const,
    page: 1,
    pageSize: 100,
    now: NOW,
  };
}

describe('/admin/audit-log loader — redacted-state filter (S144 Q4 contract)', () => {
  it('redactedFilter=all includes both redacted + unredacted rows', async () => {
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'admin.scheduler-cron.trigger-now.ok',
      actorUserId: 1,
      targetType: 'system',
      targetId: 0,
      payload: { cronName: 'cleanup-tokens' },
      auditReason: 'Admin (a@b.com) triggered cron',
      createdAt: PAST_OLD,
    });
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'auth.signin_success',
      actorUserId: 2,
      targetType: 'system',
      targetId: 0,
      payload: { provider: 'google' },
      auditReason: null,
      createdAt: PAST_RECENT,
    });
    // Mark the first as redacted manually
    await db.execute(
      sql`UPDATE audit_log SET redacted_at = NOW(3) WHERE action_type = 'admin.scheduler-cron.trigger-now.ok'`
    );

    const result = await loadAuditLogOverview({ ...baseFilters(), redactedFilter: 'all' });
    expect(result.totalCount).toBe(2);
    expect(result.rows.map((r) => r.audit.actionType).sort()).toEqual([
      'admin.scheduler-cron.trigger-now.ok',
      'auth.signin_success',
    ]);
  });

  it('redactedFilter=only_redacted excludes unredacted rows', async () => {
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'admin.scheduler-cron.trigger-now.ok',
      actorUserId: 1,
      targetType: 'system',
      targetId: 0,
      payload: { cronName: 'cleanup-tokens' },
      auditReason: 'Admin (a@b.com) ...',
      createdAt: PAST_OLD,
    });
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'auth.signin_success',
      actorUserId: 2,
      targetType: 'system',
      targetId: 0,
      payload: { provider: 'google' },
      auditReason: null,
      createdAt: PAST_RECENT,
    });
    await db.execute(
      sql`UPDATE audit_log SET redacted_at = NOW(3) WHERE action_type = 'admin.scheduler-cron.trigger-now.ok'`
    );

    const result = await loadAuditLogOverview({
      ...baseFilters(),
      redactedFilter: 'only_redacted',
    });
    expect(result.totalCount).toBe(1);
    expect(result.rows[0]?.audit.actionType).toBe('admin.scheduler-cron.trigger-now.ok');
    expect(result.rows[0]?.isRedacted).toBe(true);
  });

  it('redactedFilter=only_unredacted excludes redacted rows', async () => {
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'admin.scheduler-cron.trigger-now.ok',
      actorUserId: 1,
      targetType: 'system',
      targetId: 0,
      payload: { cronName: 'cleanup-tokens' },
      auditReason: 'Admin (a@b.com) ...',
      createdAt: PAST_OLD,
    });
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'auth.signin_success',
      actorUserId: 2,
      targetType: 'system',
      targetId: 0,
      payload: { provider: 'google' },
      auditReason: null,
      createdAt: PAST_RECENT,
    });
    await db.execute(
      sql`UPDATE audit_log SET redacted_at = NOW(3) WHERE action_type = 'admin.scheduler-cron.trigger-now.ok'`
    );

    const result = await loadAuditLogOverview({
      ...baseFilters(),
      redactedFilter: 'only_unredacted',
    });
    expect(result.totalCount).toBe(1);
    expect(result.rows[0]?.audit.actionType).toBe('auth.signin_success');
    expect(result.rows[0]?.isRedacted).toBe(false);
  });
});

describe('/admin/audit-log loader — backlog KPI (past-window + unredacted)', () => {
  it('counts only rows past the 30-day window with redacted_at IS NULL', async () => {
    // 1 row past-window + unredacted → counts as backlog
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'auth.signin_success',
      actorUserId: 1,
      targetType: 'system',
      targetId: 0,
      payload: { provider: 'google' },
      auditReason: null,
      createdAt: PAST_OLD,
    });
    // 1 row recent + unredacted → NOT past-window
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'auth.signin_success',
      actorUserId: 2,
      targetType: 'system',
      targetId: 0,
      payload: { provider: 'google' },
      auditReason: null,
      createdAt: PAST_RECENT,
    });
    // 1 row past-window + redacted → does NOT count
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'admin.scheduler-cron.trigger-now.ok',
      actorUserId: 3,
      targetType: 'system',
      targetId: 0,
      payload: { cronName: 'x' },
      auditReason: 'Admin (z@w.com) ...',
      createdAt: PAST_OLD,
    });
    await db.execute(
      sql`UPDATE audit_log SET redacted_at = NOW(3) WHERE action_type = 'admin.scheduler-cron.trigger-now.ok'`
    );

    const result = await loadAuditLogOverview(baseFilters());
    expect(result.kpis.totalRows).toBe(3);
    expect(result.kpis.redactedCount).toBe(1);
    expect(result.kpis.unredactedPastWindowCount).toBe(1);
  });
});

describe('/admin/audit-log loader — content filters', () => {
  it('action_type prefix narrows the result set', async () => {
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'admin.scheduler-cron.trigger-now.ok',
      actorUserId: 1,
      targetType: 'system',
      targetId: 0,
      payload: { cronName: 'cleanup-tokens' },
      auditReason: 'Admin (a@b.com) ...',
      createdAt: PAST_RECENT,
    });
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'auth.signin_success',
      actorUserId: 2,
      targetType: 'system',
      targetId: 0,
      payload: { provider: 'google' },
      auditReason: null,
      createdAt: PAST_RECENT,
    });

    const result = await loadAuditLogOverview({
      ...baseFilters(),
      actionTypePrefix: 'admin.scheduler-cron',
    });
    expect(result.totalCount).toBe(1);
    expect(result.rows[0]?.audit.actionType).toBe('admin.scheduler-cron.trigger-now.ok');
  });

  it('actor_user_id narrows the result set', async () => {
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'auth.signin_success',
      actorUserId: 42,
      targetType: 'system',
      targetId: 0,
      payload: { provider: 'google' },
      auditReason: null,
      createdAt: PAST_RECENT,
    });
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'auth.signin_success',
      actorUserId: 99,
      targetType: 'system',
      targetId: 0,
      payload: { provider: 'google' },
      auditReason: null,
      createdAt: PAST_RECENT,
    });

    const result = await loadAuditLogOverview({ ...baseFilters(), actorUserId: 42 });
    expect(result.totalCount).toBe(1);
    expect(result.rows[0]?.audit.actorUserId).toBe(42);
  });
});
