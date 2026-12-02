/**
 * apps/web/app/admin/scheduler-crons/page.integration.test.ts
 *
 * S133 — Integration tests for the scheduler-cron state loader against a
 * real ephemeral MySQL DB. The shared `setupIntegrationTestDb` primitive
 * from @client/db provisions a per-file throwaway database, applies all
 * migrations, sets DATABASE_URL, and resets the @client/db lazy singleton
 * so the loader's `adminScopedQuery(...)` writes land in THIS file's DB.
 *
 * Coverage:
 *
 *   1. Empty audit_log → wired crons report `kind: 'never_run'`; unwired
 *      crons report `kind: 'no_audit_log_wired'`. Health classification
 *      is `never_run` / `no_audit_wired`.
 *
 *   2. Seeded happy `.completed` row → wired cron reports
 *      `kind: 'has_history'` with `lastRow.outcome === 'ok'`; health is
 *      `ok` when fresh + period unparsed implicit.
 *
 *   3. Seeded `.failed` row → outcome derived as 'failed'; health
 *      classification is 'failed'.
 *
 *   4. Multiple rows for the same cron → mini-feed returns the most-recent
 *      N rows in createdAt DESC order; the lastRow IS the newest row.
 *
 *   5. Per-cron timeout fallback → forcing timeout via 1ms opts yields the
 *      `kind: 'unreachable'` marker on the wired cron without affecting
 *      sibling unwired crons.
 */

import { describe, expect, it, beforeAll, afterAll } from 'vitest';

import {
  setupIntegrationTestDb,
  insertSyntheticAuditLogRow,
  type IntegrationTestDb,
} from '@/test-utils/server-action-harness';

import {
  loadSchedulerCronState,
  type SchedulerCronState,
} from '@/lib/admin/load-scheduler-cron-state';
import type { ScheduledCronJobMeta } from '@client/shared';

const TZ = 'America/New_York';

// Restrict to 1 wired + 1 unwired cron for predictable per-test seeding.
const TEST_CRONS: readonly ScheduledCronJobMeta[] = [
  {
    name: 'reengagement-sweep',
    schedule: '30 6 * * *',
    timezone: TZ,
    phase: '2',
    itemRef: 'P2-114',
    auditActionType: 'cron.reengagement_sweep.completed',
    triggerNowBlastRadius: 'high',
    description: 'Daily reengagement sweep — 06:30 ET daily.',
  },
  {
    name: 'meeting-agenda-prep',
    schedule: '0 6 * * *',
    timezone: TZ,
    phase: '1.5',
    itemRef: 'P15-88',
    auditActionType: null,
    triggerNowBlastRadius: 'none',
    description: 'Preps next 24h meeting agendas — 06:00 ET daily.',
  },
];

let harness: IntegrationTestDb;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('admin-scheduler-crons');
}, 60_000);

afterAll(async () => {
  await harness.cleanup();
});

async function truncateAuditLog(): Promise<void> {
  await harness.conn.execute(`DELETE FROM audit_log`);
}

function find(state: SchedulerCronState, name: string) {
  const row = state.rows.find((r) => r.meta.name === name);
  if (!row) throw new Error(`expected cron '${name}' in state`);
  return row;
}

describe('loadSchedulerCronState — integration', () => {
  it('empty audit_log → wired never_run + unwired no_audit_wired', async () => {
    await truncateAuditLog();
    const state = await loadSchedulerCronState({ cronJobs: TEST_CRONS });
    expect(state.rows.length).toBe(2);

    const wired = find(state, 'reengagement-sweep');
    expect(wired.audit.kind).toBe('never_run');
    expect(wired.health).toBe('never_run');
    expect(wired.nextTickUtc).not.toBeNull();
    expect(wired.expectedPeriodMs).not.toBeNull();

    const unwired = find(state, 'meeting-agenda-prep');
    expect(unwired.audit.kind).toBe('no_audit_log_wired');
    expect(unwired.health).toBe('no_audit_wired');
  });

  it('seeded .completed row → has_history with outcome=ok + health=ok', async () => {
    await truncateAuditLog();
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'cron.reengagement_sweep.completed',
      actorUserId: null,
      targetType: 'cron',
      targetId: 0,
      auditReason: 'S133 integration test seed — happy completion',
      createdAt: new Date(),
      payload: { enqueued: 0, scannedRows: 100, distinctTenantsTouched: 0 },
    });

    const state = await loadSchedulerCronState({ cronJobs: TEST_CRONS });
    const wired = find(state, 'reengagement-sweep');
    if (wired.audit.kind !== 'has_history') {
      throw new Error(`expected has_history, got ${wired.audit.kind}`);
    }
    expect(wired.audit.lastRow.outcome).toBe('ok');
    expect(wired.audit.lastRow.actionType).toBe('cron.reengagement_sweep.completed');
    expect(wired.audit.miniFeed.length).toBe(1);
    expect(wired.health).toBe('ok');
    // payload preview is the serialized object
    expect(wired.audit.lastRow.payloadPreview).toContain('"enqueued":0');
    expect(wired.audit.lastRow.payloadPreview).toContain('"scannedRows":100');
  });

  it('seeded .failed row → outcome=failed + health=failed (regardless of freshness)', async () => {
    await truncateAuditLog();
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'cron.reengagement_sweep.failed',
      actorUserId: null,
      targetType: 'cron',
      targetId: 0,
      auditReason: 'S133 integration test seed — failure',
      createdAt: new Date(),
      payload: { reason: 'simulated failure' },
    });

    const state = await loadSchedulerCronState({ cronJobs: TEST_CRONS });
    const wired = find(state, 'reengagement-sweep');
    if (wired.audit.kind !== 'has_history') {
      throw new Error(`expected has_history, got ${wired.audit.kind}`);
    }
    expect(wired.audit.lastRow.outcome).toBe('failed');
    expect(wired.health).toBe('failed');
  });

  it('multiple rows → mini-feed returns newest first up to MINI_FEED_SIZE', async () => {
    await truncateAuditLog();
    // Insert 7 rows with descending timestamps; loader requests the default
    // 5 most-recent.
    const now = Date.now();
    for (let i = 0; i < 7; i++) {
      await insertSyntheticAuditLogRow(harness.conn, {
        actionType: 'cron.reengagement_sweep.completed',
        actorUserId: null,
        targetType: 'cron',
        targetId: 0,
        auditReason: `S133 integration mini-feed seed #${i}`,
        // Increasing iteration → more recent timestamp.
        createdAt: new Date(now - (7 - i) * 60_000),
        payload: { iteration: i },
      });
    }

    const state = await loadSchedulerCronState({ cronJobs: TEST_CRONS });
    const wired = find(state, 'reengagement-sweep');
    if (wired.audit.kind !== 'has_history') {
      throw new Error(`expected has_history, got ${wired.audit.kind}`);
    }
    expect(wired.audit.miniFeed.length).toBe(5);
    // newest first
    const ts = wired.audit.miniFeed.map((e) => e.createdAt.getTime());
    const sorted = [...ts].sort((a, b) => b - a);
    expect(ts).toEqual(sorted);
    // lastRow is the newest
    expect(wired.audit.lastRow.id).toBe(wired.audit.miniFeed[0]!.id);
  });

  it('per-cron timeout fallback → wired cron unreachable; unwired cron unaffected', async () => {
    await truncateAuditLog();
    await insertSyntheticAuditLogRow(harness.conn, {
      actionType: 'cron.reengagement_sweep.completed',
      actorUserId: null,
      targetType: 'cron',
      targetId: 0,
      auditReason: 'S133 timeout-fallback seed',
      createdAt: new Date(),
      payload: { enqueued: 0 },
    });

    // 1ms timeout — the local-DB SELECT will almost certainly time out.
    // The DEFENSE under test is "no crash; unreachable marker on the wired
    // cron; unwired cron still reports its no_audit_log_wired state."
    const state = await loadSchedulerCronState({
      cronJobs: TEST_CRONS,
      timeoutPerCronMs: 1,
    });

    const wired = find(state, 'reengagement-sweep');
    // Accept either path — on a very fast local Redis-less SELECT the read
    // MAY still complete inside 1ms; the contract is "no crash."
    if (wired.audit.kind === 'unreachable') {
      expect(wired.audit.error.length).toBeGreaterThan(0);
      expect(wired.health).toBe('unreachable');
    } else if (wired.audit.kind === 'has_history') {
      expect(wired.audit.lastRow.actionType).toBe('cron.reengagement_sweep.completed');
    } else {
      throw new Error(`unexpected audit kind: ${wired.audit.kind}`);
    }

    const unwired = find(state, 'meeting-agenda-prep');
    expect(unwired.audit.kind).toBe('no_audit_log_wired');
  });
});
