/**
 * packages/shared/src/queue.test.ts
 *
 * Unit tests for the shared BullMQ queue helpers.
 *
 * Mocks `ioredis` and `bullmq` at the module level so tests don't open a
 * real connection. Resets the lazy singletons between tests via
 * `__resetQueueSingletonsForTests` so each test starts clean.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ioRedisCtor: vi.fn(),
  ioRedisQuit: vi.fn().mockResolvedValue(undefined),
  queueCtor: vi.fn(),
  queueAdd: vi.fn().mockResolvedValue(undefined),
  queueClose: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('ioredis', () => ({
  default: class MockRedis {
    constructor(url: string, opts: unknown) {
      mocks.ioRedisCtor(url, opts);
    }
    quit = mocks.ioRedisQuit;
  },
}));

vi.mock('bullmq', () => ({
  Queue: class MockQueue {
    constructor(name: string, opts: unknown) {
      mocks.queueCtor(name, opts);
    }
    add = mocks.queueAdd;
    close = mocks.queueClose;
  },
}));

import {
  GDPR_ERASURE_QUEUE_NAME,
  ORCHESTRATOR_QUEUE_NAMES,
  buildGdprEraseUserIdempotencyKey,
  closeAllQueues,
  enqueueGdprEraseUser,
  getBullPrefix,
  getCleanupTokensQueue,
  getGdprEraseUserQueue,
  getQueueConnection,
  __resetQueueSingletonsForTests,
} from './queue';

const LIVE_QUEUE_GETTERS = [getGdprEraseUserQueue, getCleanupTokensQueue];

const originalRedisUrl = process.env.REDIS_URL;
const originalRedisKeyPrefix = process.env.REDIS_KEY_PREFIX;

beforeEach(() => {
  mocks.ioRedisCtor.mockClear();
  mocks.ioRedisQuit.mockClear();
  mocks.queueCtor.mockClear();
  mocks.queueAdd.mockClear();
  mocks.queueClose.mockClear();
  __resetQueueSingletonsForTests();
  // S122 — keep prefix unset by default so existing tests retain the legacy
  // `bull` shape they were authored against; prefix-specific tests opt in.
  delete process.env.REDIS_KEY_PREFIX;
});

afterEach(() => {
  if (originalRedisUrl === undefined) {
    delete process.env.REDIS_URL;
  } else {
    process.env.REDIS_URL = originalRedisUrl;
  }
  if (originalRedisKeyPrefix === undefined) {
    delete process.env.REDIS_KEY_PREFIX;
  } else {
    process.env.REDIS_KEY_PREFIX = originalRedisKeyPrefix;
  }
});

// S122 — REDIS_KEY_PREFIX namespacing for Cloudways per-app ACL.
describe('getBullPrefix / REDIS_KEY_PREFIX (S122)', () => {
  it("returns the BullMQ default 'bull' when REDIS_KEY_PREFIX is unset (local dev / CI shape)", () => {
    delete process.env.REDIS_KEY_PREFIX;
    expect(getBullPrefix()).toBe('bull');
  });

  it("returns '${REDIS_KEY_PREFIX}:bull' when REDIS_KEY_PREFIX is set (prod Cloudways shape)", () => {
    process.env.REDIS_KEY_PREFIX = 'appuser123';
    expect(getBullPrefix()).toBe('appuser123:bull');
  });

  it('treats empty REDIS_KEY_PREFIX as unset (defensive empty-string handling)', () => {
    process.env.REDIS_KEY_PREFIX = '';
    expect(getBullPrefix()).toBe('bull');
  });

  it('reads the env var at call time (not module load) so tests can flip the env between cases', () => {
    delete process.env.REDIS_KEY_PREFIX;
    expect(getBullPrefix()).toBe('bull');
    process.env.REDIS_KEY_PREFIX = 'ajskderntv';
    expect(getBullPrefix()).toBe('ajskderntv:bull');
    delete process.env.REDIS_KEY_PREFIX;
    expect(getBullPrefix()).toBe('bull');
  });

  it('forwards prefix to every producer Queue constructor when REDIS_KEY_PREFIX is set', () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.REDIS_KEY_PREFIX = 'appuser123';
    for (const get of LIVE_QUEUE_GETTERS) get();
    expect(mocks.queueCtor).toHaveBeenCalledTimes(LIVE_QUEUE_GETTERS.length);
    for (const call of mocks.queueCtor.mock.calls) {
      expect((call[1] as { prefix: string }).prefix).toBe('appuser123:bull');
    }
  });

  it("forwards 'bull' to every producer Queue constructor when REDIS_KEY_PREFIX is unset", () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    delete process.env.REDIS_KEY_PREFIX;
    for (const get of LIVE_QUEUE_GETTERS) get();
    expect(mocks.queueCtor).toHaveBeenCalledTimes(LIVE_QUEUE_GETTERS.length);
    for (const call of mocks.queueCtor.mock.calls) {
      expect((call[1] as { prefix: string }).prefix).toBe('bull');
    }
  });
});

describe('getQueueConnection', () => {
  it('throws when REDIS_URL is unset', () => {
    delete process.env.REDIS_URL;
    expect(() => getQueueConnection()).toThrow(/REDIS_URL is not set/);
  });

  it('constructs IORedis with maxRetriesPerRequest: null on first call', () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    getQueueConnection();
    expect(mocks.ioRedisCtor).toHaveBeenCalledTimes(1);
    expect(mocks.ioRedisCtor).toHaveBeenCalledWith('redis://localhost:6379', {
      maxRetriesPerRequest: null,
    });
  });

  it('returns the same instance on subsequent calls (singleton)', () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    const first = getQueueConnection();
    const second = getQueueConnection();
    expect(second).toBe(first);
    expect(mocks.ioRedisCtor).toHaveBeenCalledTimes(1);
  });
});

describe('closeAllQueues', () => {
  it('closes every instantiated queue + the connection', async () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    for (const get of LIVE_QUEUE_GETTERS) get();
    await closeAllQueues();
    expect(mocks.queueClose).toHaveBeenCalledTimes(LIVE_QUEUE_GETTERS.length);
    expect(mocks.ioRedisQuit).toHaveBeenCalledTimes(1);
  });

  it('no-ops when nothing was instantiated', async () => {
    await closeAllQueues();
    expect(mocks.queueClose).not.toHaveBeenCalled();
    expect(mocks.ioRedisQuit).not.toHaveBeenCalled();
  });

  it('lets the next getter re-instantiate (singletons reset)', async () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    getGdprEraseUserQueue();
    await closeAllQueues();
    getGdprEraseUserQueue();
    expect(mocks.ioRedisCtor).toHaveBeenCalledTimes(2);
    expect(mocks.queueCtor).toHaveBeenCalledTimes(2);
  });
});

describe('GDPR-erasure orchestrator queue (S91 / P15-65f-admin-convert-and-gdpr)', () => {
  beforeEach(() => {
    process.env.REDIS_URL = 'redis://localhost:6379';
  });

  it('exposes the canonical queue name', () => {
    expect(GDPR_ERASURE_QUEUE_NAME).toBe('gdpr-erasure');
  });

  it('getGdprEraseUserQueue constructs a Queue with the canonical name + shared connection', () => {
    getGdprEraseUserQueue();
    expect(mocks.queueCtor).toHaveBeenCalledTimes(1);
    expect(mocks.queueCtor.mock.calls[0]?.[0]).toBe('gdpr-erasure');
    const opts = mocks.queueCtor.mock.calls[0]?.[1] as { connection: unknown };
    expect(opts.connection).toBeDefined();
  });

  it('returns the same Queue instance on subsequent calls (singleton)', () => {
    const first = getGdprEraseUserQueue();
    const second = getGdprEraseUserQueue();
    expect(second).toBe(first);
    expect(mocks.queueCtor).toHaveBeenCalledTimes(1);
  });

  it('buildGdprEraseUserIdempotencyKey is deterministic from userId + triggerTimestampMs', () => {
    const key = buildGdprEraseUserIdempotencyKey({
      userId: 42,
      triggerTimestampMs: 1747200000000,
    });
    expect(key).toBe('gdpr-erasure:42:1747200000000');
  });

  it('enqueueGdprEraseUser forwards canonical name + payload + deterministic jobId + retry opts', async () => {
    const jobId = await enqueueGdprEraseUser({
      userId: 42,
      triggerTimestampMs: 1747200000000,
      actorUserId: 1,
      confirmedSubjectEmail: 'user@example.com',
      requestSource: 'gdpr_erasure',
      requestReference: 'auditor ticket #1234',
    });
    expect(jobId).toBe('gdpr-erasure:42:1747200000000');
    expect(mocks.queueAdd).toHaveBeenCalledTimes(1);
    expect(mocks.queueAdd).toHaveBeenCalledWith(
      'gdpr-erasure',
      {
        userId: 42,
        triggerTimestampMs: 1747200000000,
        actorUserId: 1,
        confirmedSubjectEmail: 'user@example.com',
        requestSource: 'gdpr_erasure',
        requestReference: 'auditor ticket #1234',
      },
      {
        jobId: 'gdpr-erasure:42:1747200000000',
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
      }
    );
  });

  it('throws when REDIS_URL is unset (callers must gate)', async () => {
    delete process.env.REDIS_URL;
    await expect(
      enqueueGdprEraseUser({
        userId: 1,
        triggerTimestampMs: 1,
        actorUserId: 1,
        confirmedSubjectEmail: 'x@example.com',
        requestSource: 'gdpr_erasure',
        requestReference: 'ref',
      })
    ).rejects.toThrow(/REDIS_URL is not set/);
  });

  it('every queue shares the IORedis connection (one connection per process)', () => {
    for (const get of LIVE_QUEUE_GETTERS) get();
    expect(mocks.queueCtor).toHaveBeenCalledTimes(LIVE_QUEUE_GETTERS.length);
    expect(mocks.ioRedisCtor).toHaveBeenCalledTimes(1);
  });

  it('orchestrator queue names are unique', () => {
    expect(new Set(ORCHESTRATOR_QUEUE_NAMES).size).toBe(ORCHESTRATOR_QUEUE_NAMES.length);
  });
});
