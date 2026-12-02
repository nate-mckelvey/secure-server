/**
 * apps/scheduler/jobs/cleanup-tokens.test.ts
 *
 * S100 — coverage for the daily cleanup-tokens cron handler (carry-94
 * closure). N=2 SCHEDULER-CRON-TRIGGERED orchestrator consumer.
 *
 * Cases:
 *   1. Dormant (REDIS_URL unset) — no enqueue, no audit row, dormancy log only.
 *   2. Happy path — enqueue called once + audit row written
 *      (`cron.cleanup_tokens.completed`) with the canonical payload shape +
 *      PII-absence (S88 / KEY-MATERIAL-LOGGING-STYLE-DEFENSE). S134 extension.
 *   3. Enqueue throws — re-throws so withGuards in crons.ts logs cron.error
 *      (next tomorrow's tick re-tries cleanly). NO audit row written on this
 *      path — the cron.error log + Sentry breadcrumb are the forensic trail.
 *      S134 extension.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  enqueueCleanupTokens: vi.fn(),
  adminScopedQuery: vi.fn(),
  dbInsertCalls: [] as Array<Record<string, unknown>>,
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock('@client/shared', () => ({
  enqueueCleanupTokens: (opts: unknown) => mocks.enqueueCleanupTokens(opts),
  buildCleanupTokensIdempotencyKey: ({ triggerTimestampMs }: { triggerTimestampMs: number }) =>
    `cleanup-tokens:tick:${triggerTimestampMs}`,
  adminScopedQuery: (reason: unknown, fn: () => Promise<unknown>) => {
    mocks.adminScopedQuery(reason);
    return fn();
  },
  logger: {
    info: (...args: unknown[]) => mocks.loggerInfo(...args),
    warn: (...args: unknown[]) => mocks.loggerWarn(...args),
    error: (...args: unknown[]) => mocks.loggerError(...args),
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

import { runCleanupTokensSweep } from './cleanup-tokens';

const originalRedisUrl = process.env.REDIS_URL;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dbInsertCalls = [];
});

afterEach(() => {
  if (originalRedisUrl === undefined) {
    delete process.env.REDIS_URL;
  } else {
    process.env.REDIS_URL = originalRedisUrl;
  }
});

describe('runCleanupTokensSweep', () => {
  it('dormant: REDIS_URL unset → no enqueue, no audit row, dormancy log only', async () => {
    delete process.env.REDIS_URL;

    await runCleanupTokensSweep();

    expect(mocks.enqueueCleanupTokens).not.toHaveBeenCalled();
    expect(mocks.dbInsertCalls).toHaveLength(0);
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      'cleanup_tokens_sweep.dormant.no_redis_url',
      expect.any(Object)
    );
  });

  it('happy path: enqueues once + writes cron.cleanup_tokens.completed audit row', async () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    mocks.enqueueCleanupTokens.mockResolvedValue('cleanup-tokens:tick:12345');

    await runCleanupTokensSweep();

    expect(mocks.enqueueCleanupTokens).toHaveBeenCalledTimes(1);
    const call = mocks.enqueueCleanupTokens.mock.calls[0]?.[0] as { triggerTimestampMs: number };
    expect(call.triggerTimestampMs).toBeGreaterThan(0);
    expect(call.triggerTimestampMs).toBeLessThanOrEqual(Date.now());

    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      'cleanup_tokens_sweep.enqueued',
      expect.objectContaining({
        idempotency_key: `cleanup-tokens:tick:${call.triggerTimestampMs}`,
      })
    );

    // S134 — audit row written
    expect(mocks.adminScopedQuery).toHaveBeenCalledWith(
      'cron.cleanup_tokens.completed.audit_write'
    );
    expect(mocks.dbInsertCalls).toHaveLength(1);
    const row = mocks.dbInsertCalls[0]!;
    expect(row.actionType).toBe('cron.cleanup_tokens.completed');
    expect(row.actorUserId).toBeNull();
    expect(row.targetType).toBe('system');
    expect(row.targetId).toBeNull();

    const payload = row.payloadJson as Record<string, unknown>;
    expect(payload.triggerTimestampMs).toBe(call.triggerTimestampMs);
    expect(payload.idempotencyKey).toBe(`cleanup-tokens:tick:${call.triggerTimestampMs}`);
    expect(payload.jobId).toBe('cleanup-tokens:tick:12345');
    expect(payload.phase).toBe('2');
    expect(payload.itemRef).toBe('P15-65f');
    expect(typeof payload.durationMs).toBe('number');

    // PII/secret-absence (KEY-MATERIAL-LOGGING-STYLE-DEFENSE; S88)
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toMatch(/@/);
    expect(serialized.toLowerCase()).not.toContain('secret');
    expect(serialized.toLowerCase()).not.toContain('password');
  });

  it('enqueue throws: re-throws + writes NO audit row (withGuards logs cron.error)', async () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    mocks.enqueueCleanupTokens.mockRejectedValue(new Error('Redis unreachable'));

    await expect(runCleanupTokensSweep()).rejects.toThrow('Redis unreachable');

    expect(mocks.loggerError).toHaveBeenCalledWith(
      'cleanup_tokens_sweep.enqueue_failed',
      expect.objectContaining({
        error: 'Redis unreachable',
      })
    );
    // S134 — no audit row on the throw path
    expect(mocks.dbInsertCalls).toHaveLength(0);
    expect(mocks.adminScopedQuery).not.toHaveBeenCalledWith(
      'cron.cleanup_tokens.completed.audit_write'
    );
  });
});
