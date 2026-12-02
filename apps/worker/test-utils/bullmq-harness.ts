/**
 * apps/worker/test-utils/bullmq-harness.ts
 *
 * S115 — BullMQ integration test harness. **ACTIVATED at S117** (Redis
 * service container added to `.github/workflows/ci.yml integration-tests`
 * job; `REDIS_URL_TEST` wired into job env). **PROD-ACTIVE at S122**
 * (REDIS_URL + REDIS_KEY_PREFIX provisioned on Cloudways; all 7 BullMQ
 * orchestrator queues namespaced under `appuser123:bull:*`). **FULL A+B+C+D
 * COVERAGE at S118-S121**: 7 BullMQ orchestrator queues each have 4
 * invariant tests (happy path / retry-then-succeed / persistent-failure→DLQ
 * / jobId dedup) running against real Redis + real MySQL in CI. Closes
 * `carry-NEW-S111-bullmq-integration-test-harness` +
 * `carry-NEW-S111-true-e2e-test-coverage`.
 *
 * Purpose:
 *
 *   The S111 direct-invoke pattern at `apps/worker/test-utils/worker-job-
 *   harness.ts` bypasses BullMQ entirely — processors are called as plain
 *   functions, which is fast + deterministic but does NOT exercise the
 *   BullMQ wrapper (retries, dead-letter routing, jobId-based dedup,
 *   per-queue concurrency limits). That's acceptable for the per-effect
 *   cascade shape (orchestrators are designed for idempotent retry; the
 *   wrapper's behavior is well-tested upstream by BullMQ itself) but leaves
 *   the queue-infrastructure surface uncovered.
 *
 *   This harness provides the missing surface. It activates ONLY when
 *   `REDIS_URL_TEST` is set in the environment (CI provisions a Redis
 *   service container; local dev uses `docker run -p 6379:6379 redis:7`).
 *   When unset, the entry helpers throw an explicit error so test files
 *   that import this can be CI-gated cleanly (no silent skip; no false
 *   pass).
 *
 * CI activation (live since S117):
 *
 *   - `.github/workflows/ci.yml` integration-tests job declares the
 *     `redis:7-alpine` service container + sets `REDIS_URL_TEST=redis://127.0.0.1:6379`
 *     in the job env. Health-check via `redis-cli ping`.
 *   - 7 `*.bullmq.integration.test.ts` files (dispatcher +
 *     process-brand-os-validation-job + 5 orchestrators) all run against
 *     this harness; each file has 4 tests (A: happy / B: retry-then-succeed
 *     / C: persistent-failure→DLQ / D: jobId dedup).
 *   - CI does NOT set `REDIS_KEY_PREFIX` so `getBullPrefix()` returns the
 *     BullMQ default `'bull'` (legacy local-dev / CI shape). Production
 *     sets `REDIS_KEY_PREFIX=appuser123` so prod writes under
 *     `appuser123:bull:*` per the S122 Cloudways ACL contract.
 *
 * Coverage this harness provides (vs direct-invoke):
 *
 *   - Retry policy (BullMQ's `attempts` + `backoff` shapes)
 *   - Dead-letter routing (handleXxxDeadLetter wrappers + DLQ queues)
 *   - jobId-based dedup at enqueue time
 *   - Worker concurrency limits
 *   - Connection-error resilience (Redis disconnect + reconnect)
 *
 * Coverage gap this does NOT close (real prod surfaces):
 *
 *   - Real Resend deliverability (mocked at the orchestrator's
 *     `send-xxx-email` helper boundary — see worker-job-harness vi.mock
 *     surface doc).
 *   - Real Stripe API calls (mocked similarly).
 *   - Cross-process Redis-singleton scenarios (single Node test process
 *     creates Queue + Worker in the same VM).
 */

import { Queue, Worker, type Job, type JobsOptions, type Processor } from 'bullmq';
import { getBullPrefix } from '@client/shared';
import IORedis, { type Redis } from 'ioredis';

/**
 * Read the test-only Redis URL. The convention is `REDIS_URL_TEST` (not
 * `REDIS_URL`) so this harness can run in a process that ALSO has the
 * production `REDIS_URL` set (e.g. a CI matrix that exercises both
 * worker-runtime + worker-integration in the same job).
 */
export function getTestRedisUrl(): string {
  const url = process.env.REDIS_URL_TEST;
  if (!url) {
    throw new Error(
      'bullmq-harness: REDIS_URL_TEST is not set. ' +
        'Set to `redis://localhost:6379` for local docker or the CI service URL. ' +
        'See docs/runbooks/redis-url-provisioning.md for prod provisioning.'
    );
  }
  return url;
}

/**
 * Construct a fresh IORedis connection for one test file. NEVER share
 * across test files — each file's setup/teardown owns its own connection
 * so concurrent test files cannot interfere via shared client state.
 *
 * `maxRetriesPerRequest: null` matches the production
 * `getQueueConnection()` shape in `packages/shared/src/queue.ts` so the
 * BullMQ Worker boot-time invariants are honored.
 */
export function createTestRedisConnection(): Redis {
  return new IORedis(getTestRedisUrl(), { maxRetriesPerRequest: null });
}

export interface BullMqTestQueueOpts<TJobData> {
  /** BullMQ queue name. Use a uniquely-timed suffix per test file. */
  queueName: string;
  /** Job processor. Same signature as `new Worker(name, processor, ...)`. */
  processor: Processor<TJobData>;
  /**
   * Optional override for the per-test Redis URL. Defaults to
   * `process.env.REDIS_URL_TEST`. Tests can pass a sub-keyspaced URL to
   * isolate per-file state if running concurrently against a shared Redis
   * (NOT recommended — use docker-compose-managed throwaway Redis instead).
   */
  redisUrl?: string;
  /**
   * Optional concurrency limit. Defaults to 1 (sequential) so per-test
   * ordering matches the direct-invoke pattern. Bump to exercise concurrency.
   */
  concurrency?: number;
  /**
   * Optional BullMQ key prefix override (S122). Defaults to
   * `getBullPrefix()` from `@client/shared` so the harness mirrors production
   * by reading `REDIS_KEY_PREFIX` from process.env. Tests that exercise
   * the prefix behavior pass an explicit value (e.g. `'test-prefix:bull'`)
   * + assert the resulting Redis keys carry it.
   */
  prefix?: string;
}

export interface BullMqTestQueue<TJobData> {
  queue: Queue<TJobData>;
  worker: Worker<TJobData>;
  connection: Redis;
  cleanup: () => Promise<void>;
}

/**
 * Set up a BullMQ Queue + Worker for an integration test. The Worker is
 * registered against the supplied processor; jobs enqueued via
 * `queue.add()` (or the `enqueueAndWaitForCompletion` helper) flow
 * through the BullMQ wrapper (retry + DLQ + dedup) and surface to the
 * processor.
 *
 * Cleanup contract: call `cleanup()` in `afterAll`. It closes the worker
 * (draining in-flight jobs), closes the queue, then quits the IORedis
 * connection.
 */
export async function setupBullMqTestQueue<TJobData>(
  opts: BullMqTestQueueOpts<TJobData>
): Promise<BullMqTestQueue<TJobData>> {
  const connection = opts.redisUrl
    ? new IORedis(opts.redisUrl, { maxRetriesPerRequest: null })
    : createTestRedisConnection();

  // S122 — apply REDIS_KEY_PREFIX to the test Queue + Worker so the harness
  // exercises the same prefix contract production uses. Tests can override
  // by passing `opts.prefix` explicitly.
  const prefix = opts.prefix ?? getBullPrefix();

  // Drain any leftover state from a prior test run on the same queue name.
  // BullMQ stores per-queue state in Redis keys prefixed with the queue
  // name; `obliterate({ force: true })` wipes them clean.
  const probeQueue = new Queue<TJobData>(opts.queueName, { connection, prefix });
  await probeQueue.obliterate({ force: true });
  await probeQueue.close();

  // Fresh Queue + Worker after the obliterate. Sharing the conn handle is
  // fine — BullMQ multiplexes per-purpose commands internally.
  const queue = new Queue<TJobData>(opts.queueName, { connection, prefix });
  const worker = new Worker<TJobData>(opts.queueName, opts.processor, {
    connection,
    concurrency: opts.concurrency ?? 1,
    prefix,
  });

  return {
    queue,
    worker,
    connection,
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

export interface EnqueueAndWaitForCompletionOpts<TJobData> {
  queue: Queue<TJobData>;
  worker: Worker<TJobData>;
  jobData: TJobData;
  /**
   * Optional jobId. When supplied, enables jobId-based dedup tests
   * (calling twice with the same jobId enqueues only once).
   */
  jobId?: string;
  /**
   * Maximum time in ms to wait for the job's completion event. Tests
   * should pick a value larger than the processor's typical runtime but
   * small enough to fail fast on hangs. Defaults to 10s.
   */
  timeoutMs?: number;
  /**
   * S117 additive — extra BullMQ JobsOptions forwarded to `queue.add()`.
   * Tests that exercise retry policy supply `{ attempts, backoff }` here;
   * tests that exercise other BullMQ knobs (priority, delay, removeOnComplete)
   * can supply them too. `jobId` from this object is overridden by the
   * top-level `opts.jobId` so the field stays the single source of truth.
   */
  jobOpts?: JobsOptions;
}

/**
 * Enqueue a job and wait for the BullMQ wrapper to invoke the processor
 * + emit the completion event. Returns the processor's resolved value.
 *
 * Resolves on the `completed` event filtered to `opts.jobId`. Rejects on
 * the `failed` event ONLY when BullMQ has exhausted the configured retry
 * budget (`job.attemptsMade >= job.opts.attempts`); intermediate-retry
 * failures are ignored so tests that supply `jobOpts: { attempts: 2 }` and
 * inject a one-shot mock failure resolve cleanly on the second attempt's
 * completion. S117 extension over the S115 skeleton.
 */
export async function enqueueAndWaitForCompletion<TJobData, TResult>(
  opts: EnqueueAndWaitForCompletionOpts<TJobData>
): Promise<TResult> {
  const timeoutMs = opts.timeoutMs ?? 10_000;

  const completion = new Promise<TResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`enqueueAndWaitForCompletion: timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onCompleted = (job: Job<TJobData>, result: TResult): void => {
      if (opts.jobId && job.id !== opts.jobId) return;
      cleanup();
      resolve(result);
    };
    const onFailed = (job: Job<TJobData> | undefined, err: Error): void => {
      if (!job) return;
      if (opts.jobId && job.id !== opts.jobId) return;
      const maxAttempts = job.opts?.attempts ?? 1;
      // Only the FINAL attempt's failure surfaces as a rejection. BullMQ
      // schedules the next retry automatically when attemptsMade < attempts.
      if (job.attemptsMade < maxAttempts) return;
      cleanup();
      reject(err);
    };

    function cleanup(): void {
      clearTimeout(timer);
      opts.worker.off('completed', onCompleted as never);
      opts.worker.off('failed', onFailed as never);
    }

    opts.worker.on('completed', onCompleted as never);
    opts.worker.on('failed', onFailed as never);
  });

  // Cast through unknown to bypass BullMQ's job-name generic discriminator;
  // `test-job` is fine for any TJobData since we don't pin a name union.
  await (opts.queue as unknown as Queue).add('test-job', opts.jobData, {
    ...opts.jobOpts,
    jobId: opts.jobId,
  });

  return completion;
}

export interface EnqueueAndWaitForDeadLetterOpts<TJobData> {
  queue: Queue<TJobData>;
  worker: Worker<TJobData>;
  jobData: TJobData;
  jobId: string;
  /**
   * BullMQ JobsOptions — typically `{ attempts: 3, backoff: { type: 'fixed', delay: 50 } }`
   * for fast DLQ-shape tests. Tests should pick a short backoff so the
   * total wall-clock for `attempts` retries stays under the default
   * `timeoutMs`.
   */
  jobOpts: JobsOptions;
  /**
   * Awaited synchronously when BullMQ surfaces the final-attempt failure.
   * The harness resolves AFTER this handler completes so callers can
   * assert on its side-effects (dead-letter audit_log row, admin email,
   * Sentry breadcrumb) immediately upon the helper resolving.
   */
  dlqHandler: (args: {
    jobData: TJobData;
    jobId: string;
    attemptsMade: number;
    error: Error;
  }) => Promise<void>;
  /**
   * Maximum time in ms to wait for the FINAL failure event. Must exceed
   * the cumulative backoff across `jobOpts.attempts` attempts. Defaults
   * to 10s — enough for `attempts: 3` with `{ type: 'fixed', delay: 50 }`
   * (~150ms total) with generous headroom.
   */
  timeoutMs?: number;
}

/**
 * S117 — Enqueue a job that is expected to exhaust its retry budget and
 * dead-letter. Mirrors the apps/worker/index.ts per-worker `failed`-
 * listener wiring (filter to final attempt, invoke the DLQ handler) so
 * tests exercise the exact behavior production uses.
 *
 * The helper:
 *   1. Subscribes to the worker's `failed` event filtered to `opts.jobId`.
 *   2. On each emission, checks `job.attemptsMade >= job.opts.attempts`.
 *      Intermediate retries are ignored.
 *   3. On the FINAL failure, awaits `opts.dlqHandler` (which writes the
 *      dead-letter audit row + admin notification email + Sentry breadcrumb).
 *   4. Resolves with `{attemptsMade, error}` so the test can assert on
 *      the BullMQ-surfaced state alongside the DLQ side-effects.
 *
 * Returns the final attempts count + error rather than throwing, since
 * final-failure is the EXPECTED outcome for this helper.
 */
export async function enqueueAndWaitForDeadLetter<TJobData>(
  opts: EnqueueAndWaitForDeadLetterOpts<TJobData>
): Promise<{ attemptsMade: number; error: Error }> {
  const timeoutMs = opts.timeoutMs ?? 10_000;

  const result = new Promise<{ attemptsMade: number; error: Error }>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      opts.worker.off('failed', onFailed as never);
      reject(new Error(`enqueueAndWaitForDeadLetter: timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onFailed = (job: Job<TJobData> | undefined, err: Error): void => {
      if (!job) return;
      if (job.id !== opts.jobId) return;
      const maxAttempts = job.opts?.attempts ?? 1;
      if (job.attemptsMade < maxAttempts) return;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.worker.off('failed', onFailed as never);

      // Invoke the DLQ handler synchronously w.r.t. the helper's resolution.
      // Errors thrown by the handler propagate to the test (callers expect
      // the DLQ handler's never-throw contract; surface violations rather
      // than mask them).
      const attemptsMade = job.attemptsMade;
      void (async () => {
        try {
          await opts.dlqHandler({
            jobData: job.data,
            jobId: opts.jobId,
            attemptsMade,
            error: err,
          });
          resolve({ attemptsMade, error: err });
        } catch (dlqErr) {
          reject(dlqErr as Error);
        }
      })();
    };

    opts.worker.on('failed', onFailed as never);
  });

  await (opts.queue as unknown as Queue).add('test-job', opts.jobData, {
    ...opts.jobOpts,
    jobId: opts.jobId,
  });

  return result;
}
