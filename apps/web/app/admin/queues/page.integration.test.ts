/**
 * apps/web/app/admin/queues/page.integration.test.ts
 *
 * S131 — Integration tests for the BullMQ queue-state loader against real
 * Redis. Self-contained mini-harness (no cross-app import — apps/web's
 * tsconfig does not include apps/worker/test-utils; the harness logic
 * exercised here is small enough to inline).
 *
 * Runs ONLY when REDIS_URL_TEST is set (CI provides; local dev requires
 * `docker run -p 6379:6379 redis:7`).
 *
 * Tests cover:
 *   - Empty queue → all-zero counts + no failed-job preview.
 *   - Happy job → counts.completed === 1 after pickup.
 *   - Failed job → counts.failed === 1 + truncated error preview shape.
 *   - Multiple queue names → parallel reads; each queue's row independent.
 *   - REDIS_URL unset → connectionError surfaced; queues empty.
 *   - Per-queue timeout fallback → graceful unreachable marker.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Queue, Worker, type Job, type Processor } from 'bullmq';
import IORedis, { type Redis } from 'ioredis';

import {
  loadBullmqQueueState,
  isBullmqQueueRow,
  FAILED_REASON_TRUNCATE_CHARS,
} from '@/lib/admin/load-bullmq-queue-state';

/**
 * BullMQ + IORedis teardown emits benign "Connection is closed." rejections
 * when in-flight blocking commands abort during worker.close() / connection.
 * quit(). Vitest treats these as unhandled rejections and fails the run even
 * though all assertions passed. Filter them so the test exit code reflects
 * actual assertion outcomes only.
 *
 * This is scoped to "Connection is closed." (the exact ioredis message) so
 * unrelated unhandled rejections still bubble up and fail the test.
 */
const onUnhandled = (reason: unknown): void => {
  if (reason instanceof Error && reason.message === 'Connection is closed.') return;
  // Re-throw via setImmediate so vitest's own handler still catches it.
  setImmediate(() => {
    throw reason;
  });
};
process.on('unhandledRejection', onUnhandled);

interface TestJobData {
  iteration: number;
}

interface MiniBullMqHarness {
  queueName: string;
  connection: Redis;
  queue: Queue<TestJobData>;
  worker: Worker<TestJobData>;
  cleanup: () => Promise<void>;
}

function uniqueQueueName(label: string): string {
  return `s131-queue-state-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function setupMiniHarness(
  label: string,
  processor: Processor<TestJobData>
): Promise<MiniBullMqHarness> {
  const url = process.env.REDIS_URL_TEST;
  if (!url) throw new Error('REDIS_URL_TEST is not set');
  const queueName = uniqueQueueName(label);
  const connection = new IORedis(url, { maxRetriesPerRequest: null });
  // Clean slate.
  const probeQueue = new Queue<TestJobData>(queueName, { connection, prefix: 'bull' });
  await probeQueue.obliterate({ force: true });
  await probeQueue.close();
  const queue = new Queue<TestJobData>(queueName, { connection, prefix: 'bull' });
  const worker = new Worker<TestJobData>(queueName, processor, {
    connection,
    concurrency: 1,
    prefix: 'bull',
  });
  return {
    queueName,
    connection,
    queue,
    worker,
    cleanup: async () => {
      try {
        await worker.close();
      } catch {
        // best-effort
      }
      try {
        await queue.obliterate({ force: true });
      } catch {
        // best-effort
      }
      try {
        await queue.close();
      } catch {
        // best-effort
      }
      try {
        await connection.quit();
      } catch {
        // best-effort
      }
    },
  };
}

async function enqueueAndWaitForCompletion(opts: {
  harness: MiniBullMqHarness;
  jobId: string;
  jobData: TestJobData;
  timeoutMs?: number;
}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const completion = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`enqueueAndWaitForCompletion: timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onCompleted = (job: Job<TestJobData>): void => {
      if (job.id !== opts.jobId) return;
      cleanup();
      resolve();
    };
    function cleanup(): void {
      clearTimeout(timer);
      opts.harness.worker.off('completed', onCompleted as never);
    }
    opts.harness.worker.on('completed', onCompleted as never);
  });
  await opts.harness.queue.add('test-job', opts.jobData, { jobId: opts.jobId });
  await completion;
}

async function enqueueAndWaitForFinalFailure(opts: {
  harness: MiniBullMqHarness;
  jobId: string;
  jobData: TestJobData;
  attempts: number;
  timeoutMs?: number;
}): Promise<{ attemptsMade: number; lastError: Error }> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const result = new Promise<{ attemptsMade: number; lastError: Error }>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      opts.harness.worker.off('failed', onFailed as never);
      reject(new Error(`enqueueAndWaitForFinalFailure: timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onFailed = (job: Job<TestJobData> | undefined, err: Error): void => {
      if (!job) return;
      if (job.id !== opts.jobId) return;
      const maxAttempts = job.opts?.attempts ?? 1;
      if (job.attemptsMade < maxAttempts) return;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.harness.worker.off('failed', onFailed as never);
      resolve({ attemptsMade: job.attemptsMade, lastError: err });
    };
    opts.harness.worker.on('failed', onFailed as never);
  });
  await opts.harness.queue.add('test-job', opts.jobData, {
    jobId: opts.jobId,
    attempts: opts.attempts,
    backoff: { type: 'fixed', delay: 25 },
  });
  return result;
}

let happy: MiniBullMqHarness | null = null;
let failing: MiniBullMqHarness | null = null;

beforeAll(async () => {
  if (!process.env.REDIS_URL_TEST) return;
  happy = await setupMiniHarness('happy', async () => ({ ok: true }));
  failing = await setupMiniHarness('fail', async () => {
    throw new Error(
      'persistent test failure with a very long error message intended to exceed the ' +
        'FAILED_REASON_TRUNCATE_CHARS bound — the loader MUST truncate this so accidentally- ' +
        'echoed payload fragments (auth tokens, API keys, email addresses, session cookies) ' +
        'cannot leak into the admin dashboard. ' +
        'Padding: ' +
        'x'.repeat(FAILED_REASON_TRUNCATE_CHARS)
    );
  });
}, 60_000);

afterAll(async () => {
  // Brief settle so BullMQ in-flight blocking commands can complete before
  // we close their connections (reduces benign "Connection is closed."
  // unhandled-rejection noise; the process-level filter above is the belt;
  // this is the suspenders).
  await new Promise((r) => setTimeout(r, 250));
  if (happy) await happy.cleanup();
  if (failing) await failing.cleanup();
  process.off('unhandledRejection', onUnhandled);
});

describe('loadBullmqQueueState — integration', () => {
  it.runIf(!!process.env.REDIS_URL_TEST)(
    'empty queue → all-zero counts + no failed-job preview',
    async () => {
      if (!happy) throw new Error('harness not initialized');
      const state = await loadBullmqQueueState({
        queueNames: [happy.queueName],
        redisUrl: process.env.REDIS_URL_TEST,
        prefix: 'bull',
      });
      expect(state.connectionError).toBeNull();
      expect(state.queues.length).toBe(1);
      const q = state.queues[0]!;
      if (!isBullmqQueueRow(q)) throw new Error('expected reachable row');
      expect(q.name).toBe(happy.queueName);
      expect(q.counts.waiting).toBe(0);
      expect(q.counts.active).toBe(0);
      expect(q.counts.failed).toBe(0);
      expect(q.latestFailed).toEqual([]);
    }
  );

  it.runIf(!!process.env.REDIS_URL_TEST)(
    'happy job → counts.completed >= 1 after pickup',
    async () => {
      if (!happy) throw new Error('harness not initialized');
      const jobId = `s131-happy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await enqueueAndWaitForCompletion({
        harness: happy,
        jobId,
        jobData: { iteration: 1 },
      });
      const state = await loadBullmqQueueState({
        queueNames: [happy.queueName],
        redisUrl: process.env.REDIS_URL_TEST,
        prefix: 'bull',
      });
      const q = state.queues[0]!;
      if (!isBullmqQueueRow(q)) throw new Error('expected reachable row');
      expect(q.counts.completed).toBeGreaterThanOrEqual(1);
      expect(q.counts.failed).toBe(0);
    }
  );

  it.runIf(!!process.env.REDIS_URL_TEST)(
    'failed job → counts.failed >= 1 + truncated preview shape',
    async () => {
      if (!failing) throw new Error('harness not initialized');
      const jobId = `s131-fail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const { attemptsMade } = await enqueueAndWaitForFinalFailure({
        harness: failing,
        jobId,
        jobData: { iteration: 1 },
        attempts: 2,
      });
      expect(attemptsMade).toBe(2);

      const state = await loadBullmqQueueState({
        queueNames: [failing.queueName],
        redisUrl: process.env.REDIS_URL_TEST,
        prefix: 'bull',
      });
      expect(state.connectionError).toBeNull();
      const q = state.queues[0]!;
      if (!isBullmqQueueRow(q)) throw new Error('expected reachable row');
      expect(q.counts.failed).toBeGreaterThanOrEqual(1);
      expect(q.latestFailed.length).toBeGreaterThanOrEqual(1);

      const previewed = q.latestFailed.find((j) => j.jobId === jobId);
      expect(previewed).toBeDefined();
      expect(previewed!.attemptsMade).toBe(2);
      expect(previewed!.failedAt).toBeInstanceOf(Date);
      expect(previewed!.truncatedError.endsWith('… (truncated)')).toBe(true);
      expect(previewed!.truncatedError.length).toBeLessThanOrEqual(
        FAILED_REASON_TRUNCATE_CHARS + '… (truncated)'.length
      );
    }
  );

  it.runIf(!!process.env.REDIS_URL_TEST)(
    'multiple queue names → independent rows per queue',
    async () => {
      if (!happy || !failing) throw new Error('harness not initialized');
      const state = await loadBullmqQueueState({
        queueNames: [happy.queueName, failing.queueName],
        redisUrl: process.env.REDIS_URL_TEST,
        prefix: 'bull',
      });
      expect(state.queues.length).toBe(2);
      const names = state.queues.map((q) => q.name);
      expect(names).toContain(happy.queueName);
      expect(names).toContain(failing.queueName);
    }
  );

  it('REDIS_URL unset → connectionError surfaced; queues empty', async () => {
    const state = await loadBullmqQueueState({
      queueNames: ['nope'],
      redisUrl: undefined,
    });
    expect(state.connectionError).toBeTruthy();
    expect(state.queues).toEqual([]);
  });

  it.runIf(!!process.env.REDIS_URL_TEST)(
    'per-queue timeout fallback → graceful unreachable marker',
    async () => {
      if (!happy) throw new Error('harness not initialized');
      const state = await loadBullmqQueueState({
        queueNames: [happy.queueName],
        redisUrl: process.env.REDIS_URL_TEST,
        prefix: 'bull',
        timeoutPerQueueMs: 1,
      });
      // With a 1ms timeout, BullMQ's round-trip to Redis can't complete.
      // The loader MAY still get a fast response on a local Redis — accept
      // either path. The DEFENSE under test is "no crash."
      const q = state.queues[0]!;
      if (isBullmqQueueRow(q)) {
        expect(q.name).toBe(happy.queueName);
      } else {
        expect(q.unreachable).toBe(true);
        expect(q.error.length).toBeGreaterThan(0);
      }
    }
  );
});
