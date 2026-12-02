/**
 * apps/scheduler/jobs/daily-health-rollup.test.ts
 *
 * S134 — coverage for the handler's audit_log completion-row wiring, extended
 * at R7 for the founder-cost-digest integration: the completion payload now
 * carries the digest outcome block, and the handler completes (writing its
 * audit row) regardless of digest outcome. The digest module itself is
 * unit-tested in `founder-cost-digest.test.ts`; here it is mocked.
 *
 * Extended again for the cron failure-streak watchdog. It has its own suite,
 * so here we only assert the wiring: both sub-runs happen and both summaries
 * reach the completion payload.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  adminScopedQuery: vi.fn(),
  dbInsertCalls: [] as Array<Record<string, unknown>>,
  loggerInfo: vi.fn(),
  runFounderCostDigest: vi.fn(),
}));

vi.mock('@client/shared', () => ({
  adminScopedQuery: (reason: unknown, fn: () => Promise<unknown>) => {
    mocks.adminScopedQuery(reason);
    return fn();
  },
  logger: {
    info: (...args: unknown[]) => mocks.loggerInfo(...args),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@client/db', () => ({
  db: {
    insert: (_table: unknown) => ({
      values: (row: Record<string, unknown>) => {
        mocks.dbInsertCalls.push(row);
        return Promise.resolve();
      },
    }),
  },
  auditLog: { __proxy: 'auditLog' },
}));

vi.mock('./founder-cost-digest', () => ({
  runFounderCostDigest: (...args: unknown[]) => mocks.runFounderCostDigest(...args),
}));

const FAILURE_STREAK_SUMMARY = {
  outcome: 'ran',
  checkedCount: 4,
  findings: [
    {
      cronName: 'config-drift-check',
      auditPrefix: 'cron.config_drift_check',
      consecutiveFailures: 15,
      streakStartedIso: '2026-07-31T05:15:03.141Z',
      lastFailureIso: '2026-08-14T05:15:02.623Z',
      lastOkIso: '2026-07-30T18:43:59.237Z',
      truncated: false,
      severity: 'outage',
    },
  ],
  checkErrors: [],
};

vi.mock('./cron-failure-streak-watchdog', () => ({
  runCronFailureStreakWatchdog: vi.fn(async () => FAILURE_STREAK_SUMMARY),
}));

import { runDailyHealthRollup } from './daily-health-rollup';

const SENT_DIGEST_RESULT = {
  digestDate: '2026-08-11',
  emailOutcome: 'sent',
  recipientCount: 2,
  totalCostUsd: 1.23456789,
  invocationCount: 42,
  errorCount: 3,
  anomaly: false,
  errorDetail: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dbInsertCalls = [];
  mocks.runFounderCostDigest.mockResolvedValue(SENT_DIGEST_RESULT);
});

describe('runDailyHealthRollup', () => {
  it('writes cron.daily_health_rollup.completed audit row with the costDigest block', async () => {
    await runDailyHealthRollup();

    expect(mocks.runFounderCostDigest).toHaveBeenCalledTimes(1);
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith(
      'cron.daily_health_rollup.completed.audit_write'
    );
    expect(mocks.dbInsertCalls).toHaveLength(1);
    const row = mocks.dbInsertCalls[0]!;
    expect(row.actionType).toBe('cron.daily_health_rollup.completed');
    expect(row.actorUserId).toBeNull();
    expect(row.targetType).toBe('system');
    expect(row.targetId).toBeNull();

    const payload = row.payloadJson as Record<string, unknown>;
    expect(payload.note).toBe('completed_with_cost_digest');
    expect(payload.phase).toBe('1.5');
    expect(payload.itemRef).toBe('P15-89+R7');
    expect(typeof payload.triggerTimestampMs).toBe('number');
    expect(typeof payload.durationMs).toBe('number');

    const costDigest = payload.costDigest as Record<string, unknown>;
    expect(costDigest.digestDate).toBe('2026-08-11');
    expect(costDigest.emailOutcome).toBe('sent');
    expect(costDigest.recipientCount).toBe(2);
    expect(costDigest.totalCostUsd).toBeCloseTo(1.23456789, 8);
    expect(costDigest.invocationCount).toBe(42);
    expect(costDigest.errorCount).toBe(3);
    expect(costDigest.anomaly).toBe(false);
    expect(costDigest.errorDetail).toBeNull();
  });

  it('runs the watchdog and carries its summary on the completion row', async () => {
    await runDailyHealthRollup();

    const row = mocks.dbInsertCalls[0]!;
    const payload = row.payloadJson as Record<string, unknown>;
    expect(payload.failureStreakWatchdog).toEqual(FAILURE_STREAK_SUMMARY);

    // The audit reason must surface the watchdog outcome — this row is what a
    // human greps when asking "was anything watching?".
    const reason = row.auditReason as string;
    expect(reason).toContain('failureStreak=ran failing=1');
  });

  it('keeps the payload free of emails / credential material (S88 hygiene)', async () => {
    await runDailyHealthRollup();

    const payload = mocks.dbInsertCalls[0]!.payloadJson as Record<string, unknown>;
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toMatch(/@/);
    expect(serialized.toLowerCase()).not.toContain('token');
    expect(serialized.toLowerCase()).not.toContain('secret');
    expect(serialized.toLowerCase()).not.toContain('password');
  });

  it('still writes the completion row when the digest reports a degraded outcome', async () => {
    mocks.runFounderCostDigest.mockResolvedValue({
      ...SENT_DIGEST_RESULT,
      emailOutcome: 'skipped_email_unconfigured',
      recipientCount: 1,
      errorDetail: 'EMAIL_PROVIDER unset/invalid in production',
    });

    await runDailyHealthRollup();

    expect(mocks.dbInsertCalls).toHaveLength(1);
    const payload = mocks.dbInsertCalls[0]!.payloadJson as Record<string, unknown>;
    const costDigest = payload.costDigest as Record<string, unknown>;
    expect(costDigest.emailOutcome).toBe('skipped_email_unconfigured');
    expect(costDigest.errorDetail).toContain('EMAIL_PROVIDER');
  });
});
