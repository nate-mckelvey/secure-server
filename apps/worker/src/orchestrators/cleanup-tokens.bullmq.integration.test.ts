/**
 * apps/worker/src/orchestrators/cleanup-tokens.bullmq.integration.test.ts
 *
 * S117 — BullMQ-routed integration tests for the S100/S113 cleanup-tokens
 * orchestrator (scheduler-cron-triggered N=2). Sibling to
 * `cleanup-tokens.integration.test.ts` (direct-invoke); exercises the
 * BullMQ wrapper (retry + DLQ + jobId dedup) over the canonical S117
 * per-queue 3-test shape.
 *
 * Failure injection note: cleanup-tokens has NO email helper (it's a
 * 4-DELETE-effect cron, distinct from the admin-triggered orchestrators
 * which all terminate with a Resend-backed email step). Per the S117 Q3
 * fall-through, retry + DLQ failures inject at the FIRST DB helper
 * (`deleteExpiredRedeemedTokensOlderThan`) so the orchestrator's
 * first-effect runEffect path exercises the failure → retry → re-attempt
 * shape that BullMQ's wrapper provides.
 *
 * The 4 @client/db cleanup helpers are mocked in aggregate via vi.mock with
 * importActual so the rest of the @client/db barrel (db pool, table proxies,
 * fixture-builders) keeps its real behavior. The default mock returns
 * `{ok: true, deletedRows: 0}` for the 3 single-bucket helpers and the
 * email-otp two-bucket variant returns
 * `{ok: true, deletedExpiredRows: 0, deletedConsumedRows: 0}` — the test
 * doesn't need real DELETE behavior since the queue-infrastructure surface
 * is what's under test (cleanup correctness is covered by the direct-invoke
 * sibling test).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

import type * as ClientDb from '@client/db';
import type { CleanupTokensJobData } from '@client/shared';

import {
  setupBullMqTestQueue,
  enqueueAndWaitForCompletion,
  enqueueAndWaitForDeadLetter,
  type BullMqTestQueue,
} from '../../test-utils/bullmq-harness';

const mocks = vi.hoisted(() => ({
  deleteExpiredRedeemedTokensOlderThan: vi.fn(),
  deleteOldUsedRecoveryCodesOlderThan: vi.fn(),
  deleteOldEmailOtpCodes: vi.fn(),
  sentryCaptureException: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
}));

vi.mock('@client/db', async () => {
  const actual = await vi.importActual<typeof ClientDb>('@client/db');
  return {
    ...actual,
    deleteExpiredRedeemedTokensOlderThan: (
      ...args: Parameters<typeof ClientDb.deleteExpiredRedeemedTokensOlderThan>
    ) => mocks.deleteExpiredRedeemedTokensOlderThan(...args),
    deleteOldUsedRecoveryCodesOlderThan: (
      ...args: Parameters<typeof ClientDb.deleteOldUsedRecoveryCodesOlderThan>
    ) => mocks.deleteOldUsedRecoveryCodesOlderThan(...args),
    deleteOldEmailOtpCodes: (...args: Parameters<typeof ClientDb.deleteOldEmailOtpCodes>) =>
      mocks.deleteOldEmailOtpCodes(...args),
  };
});

vi.mock('@sentry/node', () => ({
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
}));

// Late imports — the DB setup must run before the orchestrator module
// initializes its (vi.mock-patched) @client/db dependency.
import { setupIntegrationTestDb } from '@client/db';
import type { IntegrationTestDb } from '@client/db';

let dbHarness: IntegrationTestDb;
let bullmq: BullMqTestQueue<CleanupTokensJobData>;

beforeAll(async () => {
  dbHarness = await setupIntegrationTestDb('cleanup-tokens-bullmq');

  const { processCleanupTokensJob } = await import('./cleanup-tokens');

  const queueName = `cleanup-tokens-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  bullmq = await setupBullMqTestQueue<CleanupTokensJobData>({
    queueName,
    concurrency: 1,
    processor: async (job) =>
      processCleanupTokensJob({
        triggerTimestampMs: job.data.triggerTimestampMs,
        jobId: typeof job.id === 'string' ? job.id : undefined,
        attemptNumber: job.attemptsMade + 1,
      }),
  });
}, 60_000);

afterAll(async () => {
  if (bullmq) await bullmq.cleanup();
  if (dbHarness) await dbHarness.cleanup();
});

beforeEach(() => {
  vi.clearAllMocks();
  // Default: every helper succeeds with 0 affected rows. Tests that exercise
  // retry/DLQ override `deleteExpiredRedeemedTokensOlderThan` to reject.
  mocks.deleteExpiredRedeemedTokensOlderThan.mockResolvedValue({ ok: true, deletedRows: 0 });
  mocks.deleteOldUsedRecoveryCodesOlderThan.mockResolvedValue({ ok: true, deletedRows: 0 });
  mocks.deleteOldEmailOtpCodes.mockResolvedValue({
    ok: true,
    deletedExpiredRows: 0,
    deletedConsumedRows: 0,
  });
});

describe('processCleanupTokensJob — BullMQ integration (S117)', () => {
  it('Test A — happy path: enqueue → BullMQ wrapper → 3 effects + completion', async () => {
    const triggerTimestampMs = Date.now();
    const idempotencyKey = `cleanup-tokens:tick:${triggerTimestampMs}`;

    const result = await enqueueAndWaitForCompletion<
      CleanupTokensJobData,
      { idempotencyKey: string; perStepOutcomes: Array<{ effectName: string }> }
    >({
      queue: bullmq.queue,
      worker: bullmq.worker,
      jobId: idempotencyKey,
      jobData: { triggerTimestampMs },
    });

    expect(result.idempotencyKey).toBe(idempotencyKey);
    // Account-security tokens, recovery codes, email OTP codes. Matches the
    // direct-invoke sibling's expectation.
    expect(result.perStepOutcomes.length).toBe(3);
    expect(mocks.deleteExpiredRedeemedTokensOlderThan).toHaveBeenCalledTimes(1);
    expect(mocks.deleteOldEmailOtpCodes).toHaveBeenCalledTimes(1);

    const [auditRows] = (await dbHarness.conn.execute(
      `SELECT action_type FROM audit_log
         WHERE action_type LIKE 'orchestrator.cleanup_tokens.%'
           AND JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.idempotencyKey')) = ?
         ORDER BY id ASC`,
      [idempotencyKey]
    )) as [Array<{ action_type: string }>, unknown];
    const actionTypes = auditRows.map((r) => r.action_type);
    expect(actionTypes).toContain(
      'orchestrator.cleanup_tokens.cleanup_expired_account_security_tokens.ok'
    );
    expect(actionTypes).toContain('orchestrator.cleanup_tokens.cleanup_old_email_otp_codes.ok');
    expect(actionTypes).toContain('orchestrator.cleanup_tokens.completed');
    expect(actionTypes).not.toContain('orchestrator.cleanup_tokens.dead_letter');
  });

  it('Test B — retry then succeed: first DB helper throws once, BullMQ retries, cascade completes', async () => {
    const triggerTimestampMs = Date.now();
    const idempotencyKey = `cleanup-tokens:tick:${triggerTimestampMs}`;

    mocks.deleteExpiredRedeemedTokensOlderThan
      .mockRejectedValueOnce(new Error('transient DB outage S117 ct Test B'))
      .mockResolvedValue({ ok: true, deletedRows: 0 });

    const result = await enqueueAndWaitForCompletion<
      CleanupTokensJobData,
      { idempotencyKey: string }
    >({
      queue: bullmq.queue,
      worker: bullmq.worker,
      jobId: idempotencyKey,
      jobData: { triggerTimestampMs },
      jobOpts: {
        attempts: 2,
        backoff: { type: 'fixed', delay: 50 },
      },
      timeoutMs: 15_000,
    });

    expect(result.idempotencyKey).toBe(idempotencyKey);
    expect(mocks.deleteExpiredRedeemedTokensOlderThan).toHaveBeenCalledTimes(2);

    // First-effect failure + ok rows (1 each).
    const [stepRows] = (await dbHarness.conn.execute(
      `SELECT action_type, payload_json FROM audit_log
         WHERE action_type LIKE 'orchestrator.cleanup_tokens.cleanup_expired_account_security_tokens.%'
           AND JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.idempotencyKey')) = ?
         ORDER BY id ASC`,
      [idempotencyKey]
    )) as [Array<{ action_type: string; payload_json: Record<string, unknown> }>, unknown];
    const failedRows = stepRows.filter((r) => r.action_type.endsWith('.failed'));
    const okRows = stepRows.filter((r) => r.action_type.endsWith('.ok'));
    expect(failedRows.length).toBe(1);
    expect(okRows.length).toBe(1);
    expect(failedRows[0]!.payload_json).toMatchObject({ attemptNumber: 1 });
    expect(okRows[0]!.payload_json).toMatchObject({ attemptNumber: 2 });

    const [completedRows] = (await dbHarness.conn.execute(
      `SELECT COUNT(*) AS n FROM audit_log
         WHERE action_type = 'orchestrator.cleanup_tokens.completed'
           AND JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.idempotencyKey')) = ?`,
      [idempotencyKey]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(completedRows[0]!.n)).toBe(1);

    const [dlRows] = (await dbHarness.conn.execute(
      `SELECT COUNT(*) AS n FROM audit_log
         WHERE action_type = 'orchestrator.cleanup_tokens.dead_letter'
           AND JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.idempotencyKey')) = ?`,
      [idempotencyKey]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(dlRows[0]!.n)).toBe(0);
  });

  it('Test C — persistent failure → DLQ: first DB helper throws every attempt, dead-letter handler fires', async () => {
    const triggerTimestampMs = Date.now();
    const idempotencyKey = `cleanup-tokens:tick:${triggerTimestampMs}`;

    mocks.deleteExpiredRedeemedTokensOlderThan.mockRejectedValue(
      new Error('persistent DB outage S117 ct Test C')
    );

    const { handleCleanupTokensDeadLetter } = await import('./cleanup-tokens-dlq');

    const { attemptsMade, error } = await enqueueAndWaitForDeadLetter<CleanupTokensJobData>({
      queue: bullmq.queue,
      worker: bullmq.worker,
      jobId: idempotencyKey,
      jobData: { triggerTimestampMs },
      jobOpts: {
        attempts: 3,
        backoff: { type: 'fixed', delay: 50 },
      },
      timeoutMs: 15_000,
      dlqHandler: async (args) => {
        await handleCleanupTokensDeadLetter({
          jobData: args.jobData,
          jobId: args.jobId,
          attemptsMade: args.attemptsMade,
          error: args.error,
          env: {},
        });
      },
    });

    expect(attemptsMade).toBe(3);
    expect(error.message).toContain('persistent DB outage S117 ct Test C');
    expect(mocks.deleteExpiredRedeemedTokensOlderThan).toHaveBeenCalledTimes(3);

    const [auditRows] = (await dbHarness.conn.execute(
      `SELECT action_type, payload_json FROM audit_log
         WHERE action_type LIKE 'orchestrator.cleanup_tokens.%'
           AND JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.idempotencyKey')) = ?
         ORDER BY id ASC`,
      [idempotencyKey]
    )) as [Array<{ action_type: string; payload_json: Record<string, unknown> }>, unknown];

    const stepFailedRows = auditRows.filter((r) =>
      r.action_type.endsWith('.cleanup_expired_account_security_tokens.failed')
    );
    const stepOkRows = auditRows.filter((r) =>
      r.action_type.endsWith('.cleanup_expired_account_security_tokens.ok')
    );
    const completedRows = auditRows.filter(
      (r) => r.action_type === 'orchestrator.cleanup_tokens.completed'
    );
    const deadLetterRows = auditRows.filter(
      (r) => r.action_type === 'orchestrator.cleanup_tokens.dead_letter'
    );

    expect(stepFailedRows.length).toBe(3);
    expect(stepOkRows.length).toBe(0);
    expect(completedRows.length).toBe(0);
    expect(deadLetterRows.length).toBe(1);

    expect(deadLetterRows[0]!.payload_json).toMatchObject({
      idempotencyKey,
      triggerTimestampMs,
      attemptsMade: 3,
    });
    expect(deadLetterRows[0]!.payload_json.lastError).toContain(
      'persistent DB outage S117 ct Test C'
    );
  });

  it('Test D — jobId dedup: re-enqueuing the same idempotencyKey is a no-op (S118)', async () => {
    const triggerTimestampMs = Date.now();
    const idempotencyKey = `cleanup-tokens:tick:${triggerTimestampMs}`;

    // First add — completes via the harness. The 4 idempotent DELETE
    // effects produce the .completed row. The scheduler cron MUST be able
    // to re-enqueue the same tick without double-running cleanup; jobId
    // dedup is the BullMQ-level guarantee that supports this.
    await enqueueAndWaitForCompletion<CleanupTokensJobData, { idempotencyKey: string }>({
      queue: bullmq.queue,
      worker: bullmq.worker,
      jobId: idempotencyKey,
      jobData: { triggerTimestampMs },
    });

    expect(mocks.deleteExpiredRedeemedTokensOlderThan).toHaveBeenCalledTimes(1);

    const [completedRowsBefore] = (await dbHarness.conn.execute(
      `SELECT COUNT(*) AS n FROM audit_log
         WHERE action_type = 'orchestrator.cleanup_tokens.completed'
           AND JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.idempotencyKey')) = ?`,
      [idempotencyKey]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(completedRowsBefore[0]!.n)).toBe(1);

    const firstJob = await bullmq.queue.getJob(idempotencyKey);
    expect(firstJob?.id).toBe(idempotencyKey);

    // Second add — same jobId. BullMQ dedupes; no second pickup.
    const secondAdd = await bullmq.queue.add(
      'test-job',
      { triggerTimestampMs },
      { jobId: idempotencyKey }
    );
    expect(secondAdd.id).toBe(idempotencyKey);

    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(mocks.deleteExpiredRedeemedTokensOlderThan).toHaveBeenCalledTimes(1);

    const [completedRowsAfter] = (await dbHarness.conn.execute(
      `SELECT COUNT(*) AS n FROM audit_log
         WHERE action_type = 'orchestrator.cleanup_tokens.completed'
           AND JSON_UNQUOTE(JSON_EXTRACT(payload_json, '$.idempotencyKey')) = ?`,
      [idempotencyKey]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(completedRowsAfter[0]!.n)).toBe(1);
  });
});
