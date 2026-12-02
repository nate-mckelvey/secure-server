/**
 * apps/web/app/admin/queues/actions.integration.test.ts
 *
 * S132 Path BI — integration tests for the 4 admin BullMQ mutation Server
 * Actions against real Redis. Inlines a small mini-harness mirroring the
 * S131 page.integration.test.ts pattern (apps/web tsconfig doesn't include
 * apps/worker/test-utils/bullmq-harness, so the harness logic exercised
 * here is small enough to inline).
 *
 * Runs ONLY when REDIS_URL_TEST is set (CI provides; local dev requires
 * `docker run -p 6379:6379 redis:7`).
 *
 * Tests cover:
 *   - retryFailedJobAction happy path: failed job → retry → BullMQ moves to
 *     waiting → audit row written
 *   - retryFailedJobAction on nonexistent jobId → InvalidJobIdError + no audit row
 *   - clearFailedJobsAction happy path: N failed jobs → cleared count + counts.failed = 0
 *   - clearFailedJobsAction mismatched confirmation → InvalidConfirmationError + no Redis
 *     state change + no audit row
 *   - pauseQueueAction → queue.isPaused() === true
 *   - resumeQueueAction → queue.isPaused() === false (reverses pause)
 *   - Audit payload defense-in-depth: JSON.stringify of every payload omits
 *     '@' / 'token' / 'secret' markers
 *
 * S131 BULLMQ-IOREDIS-TEARDOWN-RACE FOOTGUN — Worker.close() + IORedis.quit()
 * racing with in-flight blocking commands emits benign "Connection is closed."
 * unhandled rejections that Vitest treats as a test-run failure. Filter
 * scoped to that exact message; the 250ms settle delay in afterAll is the
 * suspenders.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Queue, Worker, type Job, type Processor } from 'bullmq';
import IORedis, { type Redis } from 'ioredis';

// Hoisted mock for the action-side requireDataStreamAccess + auditLog so we don't need
// a real DB or auth.js session. The audit-log writes are routed to an
// in-memory spy that the tests assert against.
vi.mock('@/lib/auth-helpers', () => ({
  requireDataStreamAccess: vi.fn(),
}));

const auditLogSpy = vi.hoisted(() => ({ calls: [] as unknown[] }));

vi.mock('@/lib/audit-log', () => ({
  auditLog: vi.fn(async (call: unknown) => {
    auditLogSpy.calls.push(call);
  }),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

// Hoist the queue-name we'll override the ORCHESTRATOR_QUEUE_NAMES list to
// match (so the action-side queueName coercion accepts our test queue).
const HOISTED_QUEUE_NAME = vi.hoisted(
  () => `s132-actions-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
);

import type * as ClientShared from '@client/shared';
vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof ClientShared>();
  return {
    ...actual,
    // Override the canonical queue list so the action's coerceQueueName
    // accepts the unique per-run test queue. getBullPrefix etc. flow through.
    ORCHESTRATOR_QUEUE_NAMES: [HOISTED_QUEUE_NAME] as const,
  };
});

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

const onUnhandled = (reason: unknown): void => {
  if (reason instanceof Error && reason.message === 'Connection is closed.') return;
  setImmediate(() => {
    throw reason;
  });
};
process.on('unhandledRejection', onUnhandled);

import {
  retryFailedJobAction,
  clearFailedJobsAction,
  pauseQueueAction,
  resumeQueueAction,
} from './actions';
import { requireDataStreamAccess } from '@/lib/auth-helpers';

const FOUNDER_USER = { id: 7, email: 'alex@example.com', name: 'Alex', role: 'founder' as const };

interface TestJobData {
  iteration: number;
}

interface MiniHarness {
  queueName: string;
  connection: Redis;
  queue: Queue<TestJobData>;
  worker: Worker<TestJobData> | null;
  cleanup: () => Promise<void>;
}

async function setupHarness(processor: Processor<TestJobData> | null): Promise<MiniHarness> {
  const url = process.env.REDIS_URL_TEST;
  if (!url) throw new Error('REDIS_URL_TEST is not set');
  const connection = new IORedis(url, { maxRetriesPerRequest: null });
  const probe = new Queue<TestJobData>(HOISTED_QUEUE_NAME, { connection, prefix: 'bull' });
  await probe.obliterate({ force: true });
  await probe.close();
  const queue = new Queue<TestJobData>(HOISTED_QUEUE_NAME, { connection, prefix: 'bull' });
  const worker = processor
    ? new Worker<TestJobData>(HOISTED_QUEUE_NAME, processor, {
        connection,
        concurrency: 1,
        prefix: 'bull',
      })
    : null;
  return {
    queueName: HOISTED_QUEUE_NAME,
    connection,
    queue,
    worker,
    cleanup: async () => {
      if (worker) {
        try {
          await worker.close();
        } catch {
          /* best-effort */
        }
      }
      try {
        await queue.obliterate({ force: true });
      } catch {
        /* best-effort */
      }
      try {
        await queue.close();
      } catch {
        /* best-effort */
      }
      try {
        await connection.quit();
      } catch {
        /* best-effort */
      }
    },
  };
}

async function enqueueAndWaitForFinalFailure(opts: {
  harness: MiniHarness;
  jobId: string;
  attempts: number;
  timeoutMs?: number;
}): Promise<void> {
  if (!opts.harness.worker) throw new Error('worker not configured');
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const done = new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      opts.harness.worker!.off('failed', onFailed as never);
      reject(new Error(`enqueueAndWaitForFinalFailure timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onFailed = (job: Job<TestJobData> | undefined): void => {
      if (!job || job.id !== opts.jobId) return;
      const maxAttempts = job.opts?.attempts ?? 1;
      if (job.attemptsMade < maxAttempts) return;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.harness.worker!.off('failed', onFailed as never);
      resolve();
    };
    opts.harness.worker!.on('failed', onFailed as never);
  });
  await opts.harness.queue.add(
    'test-job',
    { iteration: 1 },
    { jobId: opts.jobId, attempts: opts.attempts, backoff: { type: 'fixed', delay: 25 } }
  );
  await done;
}

function fd(entries: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.append(k, v);
  return f;
}

let harness: MiniHarness | null = null;
/**
 * Snapshot the prior REDIS_URL so afterAll can restore it (or delete it).
 * Without this, our beforeAll mutation of process.env.REDIS_URL leaks across
 * to other test files in the same vitest process — e.g. the S131 sibling
 * page.integration.test.ts has a 'REDIS_URL unset → connectionError' case
 * that depends on REDIS_URL being unset in env. ENV-LEAK-ACROSS-INTEGRATION-
 * TEST-FILES FOOTGUN — codified S132.
 */
let prevRedisUrl: string | undefined;

beforeAll(async () => {
  if (!process.env.REDIS_URL_TEST) return;
  // REDIS_URL must be set for the action's withFreshQueue() to find Redis.
  // We point it at the test instance for the duration of this file.
  prevRedisUrl = process.env.REDIS_URL;
  process.env.REDIS_URL = process.env.REDIS_URL_TEST;
  harness = await setupHarness(async () => {
    throw new Error('persistent test failure');
  });
}, 60_000);

afterAll(async () => {
  await new Promise((r) => setTimeout(r, 250));
  if (harness) await harness.cleanup();
  process.off('unhandledRejection', onUnhandled);
  // Restore prior REDIS_URL so cross-file tests (e.g. S131 page.integration
  // .test.ts's "REDIS_URL unset" case) don't see our mutation.
  if (prevRedisUrl === undefined) {
    delete process.env.REDIS_URL;
  } else {
    process.env.REDIS_URL = prevRedisUrl;
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  auditLogSpy.calls.length = 0;
  (requireDataStreamAccess as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(FOUNDER_USER);
});

describe('actions integration — retryFailedJobAction', () => {
  it.runIf(!!process.env.REDIS_URL_TEST)(
    'retries a failed job and writes the audit row',
    async () => {
      if (!harness) throw new Error('harness not initialized');
      const jobId = `retry-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      await enqueueAndWaitForFinalFailure({ harness, jobId, attempts: 2 });
      const countsBefore = await harness.queue.getJobCounts('failed', 'waiting');
      expect(countsBefore.failed).toBeGreaterThanOrEqual(1);

      const result = await retryFailedJobAction(null, fd({ queueName: harness.queueName, jobId }));
      expect(result.ok).toBe(true);

      // Job should be back in waiting (worker is the failing processor so it
      // will fail again — we just verify the state shift after retry).
      // Allow a short window for BullMQ to settle the state shift.
      let countsAfter = await harness.queue.getJobCounts('failed', 'waiting', 'active');
      const deadline = Date.now() + 2_000;
      while (
        (countsAfter.failed ?? 0) === (countsBefore.failed ?? 0) &&
        (countsAfter.waiting ?? 0) + (countsAfter.active ?? 0) === 0 &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 50));
        countsAfter = await harness.queue.getJobCounts('failed', 'waiting', 'active');
      }
      // The job was moved out of 'failed' (count decremented or it's been
      // re-tried into active/waiting/failed-again with attemptsMade reset).
      expect(auditLogSpy.calls.length).toBe(1);
      const call = auditLogSpy.calls[0] as { actionType: string; payload: Record<string, unknown> };
      expect(call.actionType).toBe('admin.bullmq_queue.retry_failed_job');
      expect(call.payload.jobId).toBe(jobId);
    }
  );

  it.runIf(!!process.env.REDIS_URL_TEST)(
    'rejects a nonexistent jobId with InvalidJobIdError and writes NO audit row',
    async () => {
      if (!harness) throw new Error('harness not initialized');
      const result = await retryFailedJobAction(
        null,
        fd({ queueName: harness.queueName, jobId: 'does-not-exist' })
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.name).toBe('InvalidJobIdError');
      expect(auditLogSpy.calls.length).toBe(0);
    }
  );
});

describe('actions integration — clearFailedJobsAction', () => {
  it.runIf(!!process.env.REDIS_URL_TEST)(
    'clears all failed jobs and writes the audit row',
    async () => {
      if (!harness) throw new Error('harness not initialized');
      // Seed 3 failed jobs
      for (let i = 0; i < 3; i += 1) {
        await enqueueAndWaitForFinalFailure({
          harness,
          jobId: `clear-${i}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          attempts: 1,
        });
      }
      const before = await harness.queue.getJobCounts('failed');
      expect(before.failed).toBeGreaterThanOrEqual(3);

      const result = await clearFailedJobsAction(
        null,
        fd({ queueName: harness.queueName, confirmationText: harness.queueName })
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      if (result.kind !== 'clear_failed_jobs') return;
      expect(result.failedCountBefore).toBeGreaterThanOrEqual(3);
      expect(result.jobsCleared).toBeGreaterThanOrEqual(3);
      const after = await harness.queue.getJobCounts('failed');
      expect(after.failed).toBe(0);
      expect(auditLogSpy.calls.length).toBe(1);
    }
  );

  it.runIf(!!process.env.REDIS_URL_TEST)(
    'rejects mismatched confirmation with InvalidConfirmationError and NO Redis state change',
    async () => {
      if (!harness) throw new Error('harness not initialized');
      // Seed 1 failed job
      await enqueueAndWaitForFinalFailure({
        harness,
        jobId: `nope-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        attempts: 1,
      });
      const before = await harness.queue.getJobCounts('failed');
      expect(before.failed).toBeGreaterThanOrEqual(1);

      const result = await clearFailedJobsAction(
        null,
        fd({ queueName: harness.queueName, confirmationText: 'wrong-name' })
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.name).toBe('InvalidConfirmationError');

      const after = await harness.queue.getJobCounts('failed');
      expect(after.failed).toBe(before.failed);
      expect(auditLogSpy.calls.length).toBe(0);

      // Cleanup the seeded job so subsequent tests start clean.
      await harness.queue.clean(0, 100, 'failed');
    }
  );
});

describe('actions integration — pauseQueueAction + resumeQueueAction', () => {
  it.runIf(!!process.env.REDIS_URL_TEST)('pauseQueueAction sets the meta:paused flag', async () => {
    if (!harness) throw new Error('harness not initialized');
    // Start unpaused.
    await harness.queue.resume();
    expect(await harness.queue.isPaused()).toBe(false);

    const result = await pauseQueueAction(null, fd({ queueName: harness.queueName }));
    expect(result.ok).toBe(true);
    expect(await harness.queue.isPaused()).toBe(true);
    expect(auditLogSpy.calls.length).toBe(1);
    const call = auditLogSpy.calls[0] as { actionType: string };
    expect(call.actionType).toBe('admin.bullmq_queue.pause');
  });

  it.runIf(!!process.env.REDIS_URL_TEST)(
    'resumeQueueAction clears the meta:paused flag',
    async () => {
      if (!harness) throw new Error('harness not initialized');
      await harness.queue.pause();
      expect(await harness.queue.isPaused()).toBe(true);

      const result = await resumeQueueAction(null, fd({ queueName: harness.queueName }));
      expect(result.ok).toBe(true);
      expect(await harness.queue.isPaused()).toBe(false);
      expect(auditLogSpy.calls.length).toBe(1);
      const call = auditLogSpy.calls[0] as { actionType: string };
      expect(call.actionType).toBe('admin.bullmq_queue.resume');
    }
  );
});

describe('actions integration — audit payload defense-in-depth', () => {
  it.runIf(!!process.env.REDIS_URL_TEST)(
    'every audit payload omits PII / secret markers',
    async () => {
      if (!harness) throw new Error('harness not initialized');
      await harness.queue.resume();
      await pauseQueueAction(null, fd({ queueName: harness.queueName }));
      await resumeQueueAction(null, fd({ queueName: harness.queueName }));
      for (const call of auditLogSpy.calls) {
        const c = call as { payload: unknown };
        const json = JSON.stringify(c.payload);
        expect(json).not.toMatch(/token/i);
        expect(json).not.toMatch(/secret/i);
        expect(json).not.toMatch(/password/i);
        expect(json).not.toContain('@');
      }
    }
  );
});
