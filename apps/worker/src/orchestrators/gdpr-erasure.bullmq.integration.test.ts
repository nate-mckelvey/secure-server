/**
 * apps/worker/src/orchestrators/gdpr-erasure.bullmq.integration.test.ts
 *
 * S117 — BullMQ-routed integration tests for the S91/S113 gdpr-erasure
 * orchestrator. Sibling to `gdpr-erasure.integration.test.ts` (direct-
 * invoke); exercises the BullMQ wrapper (retry + DLQ + jobId dedup) over
 * the canonical S117 per-queue 3-test shape (happy + retry + DLQ).
 *
 * Failure injection: the `send_gdpr_completion_email` helper (step 9, the
 * final effect) is mocked to throw. The prior 9 effects (chat_messages
 * soft-delete + agent_invocations soft-delete + audit_log redaction
 * acceleration + 6 2FA-table sweeps) are idempotent on retry — each
 * subsequent attempt re-runs them harmlessly with 0 affected rows. The
 * test asserts the email-step failure surfaces correctly through BullMQ's
 * retry + DLQ machinery.
 *
 * Minimal fixture: a single subject user (no chat_messages, no 2FA rows).
 * The 9 idempotent effects all return rowsAffected=0; the email step is
 * the only failure point under test. (The 10-effect lifecycle assertion
 * lives in the direct-invoke test file.)
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

import { setupIntegrationTestDb } from '@client/db';
import type { IntegrationTestDb } from '@client/db';
import type { GdprEraseUserJobData } from '@client/shared';

import {
  setupBullMqTestQueue,
  enqueueAndWaitForCompletion,
  enqueueAndWaitForDeadLetter,
  type BullMqTestQueue,
} from '../../test-utils/bullmq-harness';

const mocks = vi.hoisted(() => ({
  sendGdprCompletionEmail: vi.fn(),
  sentryCaptureException: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
}));

vi.mock('@sentry/node', () => ({
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
}));

vi.mock('./_lib/send-gdpr-completion-email', () => ({
  sendGdprCompletionEmail: (...args: unknown[]) => mocks.sendGdprCompletionEmail(...args),
}));

let dbHarness: IntegrationTestDb;
let bullmq: BullMqTestQueue<GdprEraseUserJobData>;

interface InsertResult {
  insertId: number;
}

async function insertUser(suffix: string): Promise<number> {
  const [r] = (await dbHarness.conn.execute(
    `INSERT INTO users (email, name, role, email_verified, created_at, updated_at)
     VALUES (?, 'GDPR User', 'client_user', NOW(3), NOW(3), NOW(3))`,
    [`${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@s117-gdpr.local`]
  )) as unknown as [InsertResult, unknown];
  return r.insertId;
}

async function seedFixture(): Promise<{
  subjectUserId: number;
  actorUserId: number;
  subjectEmail: string;
}> {
  const subjectUserId = await insertUser('subject');
  const actorUserId = await insertUser('actor');
  // Re-read the subject's email since insertUser embeds randomness.
  const [rows] = (await dbHarness.conn.execute(`SELECT email FROM users WHERE id = ?`, [
    subjectUserId,
  ])) as [Array<{ email: string }>, unknown];
  return { subjectUserId, actorUserId, subjectEmail: rows[0]!.email };
}

beforeAll(async () => {
  dbHarness = await setupIntegrationTestDb('gdpr-erasure-bullmq');

  const { processGdprEraseUserJob } = await import('./gdpr-erasure');

  const queueName = `gdpr-erasure-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  bullmq = await setupBullMqTestQueue<GdprEraseUserJobData>({
    queueName,
    concurrency: 1,
    processor: async (job) =>
      processGdprEraseUserJob({
        userId: job.data.userId,
        triggerTimestampMs: job.data.triggerTimestampMs,
        actorUserId: job.data.actorUserId,
        confirmedSubjectEmail: job.data.confirmedSubjectEmail,
        requestSource: job.data.requestSource,
        requestReference: job.data.requestReference,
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
  mocks.sendGdprCompletionEmail.mockResolvedValue({
    providerMessageId: 'resend-msg-id-s117-gdpr-happy',
  });
});

describe('processGdprEraseUserJob — BullMQ integration (S117)', () => {
  it('Test A — happy path: enqueue → BullMQ wrapper → 10 effects + completion', async () => {
    const fx = await seedFixture();
    const triggerTimestampMs = Date.now();
    const idempotencyKey = `gdpr-erasure:${fx.subjectUserId}:${triggerTimestampMs}`;

    const result = await enqueueAndWaitForCompletion<
      GdprEraseUserJobData,
      { idempotencyKey: string; perStepOutcomes: Array<{ effectName: string }> }
    >({
      queue: bullmq.queue,
      worker: bullmq.worker,
      jobId: idempotencyKey,
      jobData: {
        userId: fx.subjectUserId,
        triggerTimestampMs,
        actorUserId: fx.actorUserId,
        confirmedSubjectEmail: fx.subjectEmail,
        requestSource: 'gdpr_erasure',
        requestReference: 'S117 BullMQ happy path',
      },
    });

    expect(result.idempotencyKey).toBe(idempotencyKey);
    expect(result.perStepOutcomes.length).toBe(10);
    expect(result.perStepOutcomes[9]!.effectName).toBe('send_gdpr_completion_email');

    expect(mocks.sendGdprCompletionEmail).toHaveBeenCalledTimes(1);

    const [auditRows] = (await dbHarness.conn.execute(
      `SELECT action_type FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
         ORDER BY id ASC`,
      [fx.subjectUserId]
    )) as [Array<{ action_type: string }>, unknown];
    const actionTypes = auditRows.map((r) => r.action_type);
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.send_gdpr_completion_email.ok');
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.completed');
    expect(actionTypes).not.toContain('orchestrator.gdpr_erasure.dead_letter');
  });

  it('Test B — retry then succeed: completion email throws once, BullMQ retries, cascade completes', async () => {
    const fx = await seedFixture();
    const triggerTimestampMs = Date.now();
    const idempotencyKey = `gdpr-erasure:${fx.subjectUserId}:${triggerTimestampMs}`;

    mocks.sendGdprCompletionEmail
      .mockRejectedValueOnce(new Error('transient resend outage S117 gdpr Test B'))
      .mockResolvedValue({ providerMessageId: 'resend-msg-id-s117-gdpr-retry-ok' });

    const result = await enqueueAndWaitForCompletion<
      GdprEraseUserJobData,
      { idempotencyKey: string }
    >({
      queue: bullmq.queue,
      worker: bullmq.worker,
      jobId: idempotencyKey,
      jobData: {
        userId: fx.subjectUserId,
        triggerTimestampMs,
        actorUserId: fx.actorUserId,
        confirmedSubjectEmail: fx.subjectEmail,
        requestSource: 'gdpr_erasure',
        requestReference: 'S117 BullMQ retry-then-succeed',
      },
      jobOpts: {
        attempts: 2,
        backoff: { type: 'fixed', delay: 50 },
      },
      timeoutMs: 15_000,
    });

    expect(result.idempotencyKey).toBe(idempotencyKey);
    expect(mocks.sendGdprCompletionEmail).toHaveBeenCalledTimes(2);

    const [emailRows] = (await dbHarness.conn.execute(
      `SELECT action_type, payload_json FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type LIKE 'orchestrator.gdpr_erasure.send_gdpr_completion_email.%'
         ORDER BY id ASC`,
      [fx.subjectUserId]
    )) as [Array<{ action_type: string; payload_json: Record<string, unknown> }>, unknown];
    const emailFailed = emailRows.filter((r) => r.action_type.endsWith('.failed'));
    const emailOk = emailRows.filter((r) => r.action_type.endsWith('.ok'));
    expect(emailFailed.length).toBe(1);
    expect(emailOk.length).toBe(1);
    expect(emailFailed[0]!.payload_json).toMatchObject({ attemptNumber: 1 });
    expect(emailOk[0]!.payload_json).toMatchObject({ attemptNumber: 2 });

    const [completedRows] = (await dbHarness.conn.execute(
      `SELECT COUNT(*) AS n FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'orchestrator.gdpr_erasure.completed'`,
      [fx.subjectUserId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(completedRows[0]!.n)).toBe(1);

    const [dlRows] = (await dbHarness.conn.execute(
      `SELECT COUNT(*) AS n FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'orchestrator.gdpr_erasure.dead_letter'`,
      [fx.subjectUserId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(dlRows[0]!.n)).toBe(0);
  });

  it('Test C — persistent failure → DLQ: completion email throws every attempt, dead-letter handler fires', async () => {
    const fx = await seedFixture();
    const triggerTimestampMs = Date.now();
    const idempotencyKey = `gdpr-erasure:${fx.subjectUserId}:${triggerTimestampMs}`;

    mocks.sendGdprCompletionEmail.mockRejectedValue(
      new Error('persistent resend outage S117 gdpr Test C')
    );

    const { handleGdprEraseUserDeadLetter } = await import('./gdpr-erasure-dlq');

    const { attemptsMade, error } = await enqueueAndWaitForDeadLetter<GdprEraseUserJobData>({
      queue: bullmq.queue,
      worker: bullmq.worker,
      jobId: idempotencyKey,
      jobData: {
        userId: fx.subjectUserId,
        triggerTimestampMs,
        actorUserId: fx.actorUserId,
        confirmedSubjectEmail: fx.subjectEmail,
        requestSource: 'gdpr_erasure',
        requestReference: 'S117 BullMQ DLQ Test C',
      },
      jobOpts: {
        attempts: 3,
        backoff: { type: 'fixed', delay: 50 },
      },
      timeoutMs: 15_000,
      dlqHandler: async (args) => {
        await handleGdprEraseUserDeadLetter({
          jobData: args.jobData,
          jobId: args.jobId,
          attemptsMade: args.attemptsMade,
          error: args.error,
          env: {},
        });
      },
    });

    expect(attemptsMade).toBe(3);
    expect(error.message).toContain('persistent resend outage S117 gdpr Test C');
    expect(mocks.sendGdprCompletionEmail).toHaveBeenCalledTimes(3);

    const [auditRows] = (await dbHarness.conn.execute(
      `SELECT action_type, payload_json FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
         ORDER BY id ASC`,
      [fx.subjectUserId]
    )) as [Array<{ action_type: string; payload_json: Record<string, unknown> }>, unknown];

    const emailFailed = auditRows.filter((r) =>
      r.action_type.endsWith('.send_gdpr_completion_email.failed')
    );
    const emailOk = auditRows.filter((r) =>
      r.action_type.endsWith('.send_gdpr_completion_email.ok')
    );
    const completedRows = auditRows.filter(
      (r) => r.action_type === 'orchestrator.gdpr_erasure.completed'
    );
    const deadLetterRows = auditRows.filter(
      (r) => r.action_type === 'orchestrator.gdpr_erasure.dead_letter'
    );

    expect(emailFailed.length).toBe(3);
    expect(emailOk.length).toBe(0);
    expect(completedRows.length).toBe(0);
    expect(deadLetterRows.length).toBe(1);

    expect(deadLetterRows[0]!.payload_json).toMatchObject({
      idempotencyKey,
      userId: fx.subjectUserId,
      attemptsMade: 3,
    });
    expect(deadLetterRows[0]!.payload_json.lastError).toContain(
      'persistent resend outage S117 gdpr Test C'
    );
  });

  it('Test D — jobId dedup: re-enqueuing the same idempotencyKey is a no-op (S118)', async () => {
    const fx = await seedFixture();
    const triggerTimestampMs = Date.now();
    const idempotencyKey = `gdpr-erasure:${fx.subjectUserId}:${triggerTimestampMs}`;

    // First add — completes via the harness. The 9 idempotent pre-email
    // effects (audit_log redaction filter etc) + the email send produce
    // the .completed row.
    await enqueueAndWaitForCompletion<GdprEraseUserJobData, { idempotencyKey: string }>({
      queue: bullmq.queue,
      worker: bullmq.worker,
      jobId: idempotencyKey,
      jobData: {
        userId: fx.subjectUserId,
        triggerTimestampMs,
        actorUserId: fx.actorUserId,
        confirmedSubjectEmail: fx.subjectEmail,
        requestSource: 'gdpr_erasure',
        requestReference: 'S118 BullMQ dedup Test D',
      },
    });

    expect(mocks.sendGdprCompletionEmail).toHaveBeenCalledTimes(1);

    const [completedRowsBefore] = (await dbHarness.conn.execute(
      `SELECT COUNT(*) AS n FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'orchestrator.gdpr_erasure.completed'`,
      [fx.subjectUserId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(completedRowsBefore[0]!.n)).toBe(1);

    const firstJob = await bullmq.queue.getJob(idempotencyKey);
    expect(firstJob?.id).toBe(idempotencyKey);

    // Second add — same jobId. BullMQ dedupes; no second pickup. Critical
    // for GDPR/CCPA: a duplicate erasure cascade would write a second
    // completion email + a second .completed audit row, which would surface
    // as a second compliance-attestation timestamp. The dedup MUST hold.
    const secondAdd = await bullmq.queue.add(
      'test-job',
      {
        userId: fx.subjectUserId,
        triggerTimestampMs,
        actorUserId: fx.actorUserId,
        confirmedSubjectEmail: fx.subjectEmail,
        requestSource: 'gdpr_erasure',
        requestReference: 'S118 BullMQ dedup Test D second-add',
      },
      { jobId: idempotencyKey }
    );
    expect(secondAdd.id).toBe(idempotencyKey);

    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(mocks.sendGdprCompletionEmail).toHaveBeenCalledTimes(1);

    const [completedRowsAfter] = (await dbHarness.conn.execute(
      `SELECT COUNT(*) AS n FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
           AND action_type = 'orchestrator.gdpr_erasure.completed'`,
      [fx.subjectUserId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(completedRowsAfter[0]!.n)).toBe(1);
  });
});
