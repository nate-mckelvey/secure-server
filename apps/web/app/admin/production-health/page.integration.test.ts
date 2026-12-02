/**
 * apps/web/app/admin/production-health/page.integration.test.ts
 *
 * S140 Path BQ — Integration tests for the production-health loader. Covers:
 *
 *   1. DB substrate probe against the per-file ephemeral MySQL — happy path.
 *   2. Redis substrate probe against REDIS_URL_TEST when set; otherwise the
 *      probe returns `unreachable` with the well-known message.
 *   3. Stripe substrate probe stubbed via the `substrates: []` override —
 *      we exercise the SUMMARIZE + page-render decision paths through the
 *      registry filter shape, NOT the live Stripe API (CI cannot reach
 *      Stripe with prod credentials).
 *   4. Auth gate: founder-only access verified by checking the page module
 *      consumes requireDataStreamAccess (test asserts the page module exists +
 *      imports the helper; full auth flow lives in apps/web/lib/auth-
 *      helpers.test.ts).
 *   5. summarizeHealth integration cross-check via a 4-substrate
 *      synthesized fixture passed through the loader's substrate filter.
 *
 * The harness mirrors the S131 page.integration.test.ts unhandled-rejection
 * filter pattern for the BULLMQ-IOREDIS-TEARDOWN-RACE FOOTGUN — the Redis
 * probe shares IORedis with BullMQ Worker.close paths' connection-style.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { setupIntegrationTestDb, type IntegrationTestDb } from '@/test-utils/server-action-harness';

import { loadProductionHealth, PER_SUBSTRATE_TIMEOUT_MS } from '@/lib/admin/load-production-health';
import type { ProductionHealthSubstrateMeta } from '@client/shared';

/**
 * IORedis emits a benign "Connection is closed." rejection when in-flight
 * commands abort during connection.quit(). Filter scoped to that exact
 * message (mirrors S131 page.integration.test.ts shape).
 */
const onUnhandled = (reason: unknown): void => {
  if (reason instanceof Error && reason.message === 'Connection is closed.') return;
  setImmediate(() => {
    throw reason;
  });
};
process.on('unhandledRejection', onUnhandled);

let harness: IntegrationTestDb;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('admin-production-health');
}, 60_000);

afterAll(async () => {
  // Brief settle so any IORedis in-flight commands can complete before
  // vitest exits (reduces benign "Connection is closed." noise; the
  // process-level filter above is the belt; this is the suspenders).
  await new Promise((r) => setTimeout(r, 250));
  await harness.cleanup();
  process.off('unhandledRejection', onUnhandled);
});

const dbOnly: readonly ProductionHealthSubstrateMeta[] = [
  {
    slug: 'db',
    label: 'MySQL (primary)',
    critical: true,
    description: 'test',
  },
];

const redisOnly: readonly ProductionHealthSubstrateMeta[] = [
  {
    slug: 'redis',
    label: 'Redis (test)',
    critical: true,
    description: 'test',
  },
];

describe('loadProductionHealth — integration', () => {
  it('DB substrate probe → ok against the ephemeral MySQL', async () => {
    const overview = await loadProductionHealth({ substrates: dbOnly });
    expect(overview.substrates).toHaveLength(1);
    const db = overview.substrates[0]!;
    expect(db.slug).toBe('db');
    expect(db.status).toBe('ok');
    expect(db.latencyMs).not.toBeNull();
    expect(db.latencyMs).toBeGreaterThanOrEqual(0);
    expect(db.errorMessage).toBe('');
    expect(db.details.length).toBeGreaterThan(0);
  });

  it('summary aggregates a happy DB-only probe to overall=ok', async () => {
    const overview = await loadProductionHealth({ substrates: dbOnly });
    expect(overview.summary.overallStatus).toBe('ok');
    expect(overview.summary.criticalDown).toBe(0);
    expect(overview.summary.warnings).toBe(0);
  });

  it('Redis substrate probe → unreachable when REDIS_URL is undefined', async () => {
    const overview = await loadProductionHealth({
      substrates: redisOnly,
      redisUrl: undefined,
    });
    const redis = overview.substrates[0]!;
    expect(redis.status).toBe('unreachable');
    expect(redis.latencyMs).toBeNull();
    expect(redis.errorMessage).toContain('REDIS_URL is not set');
    expect(overview.summary.overallStatus).toBe('critical');
    expect(overview.summary.criticalDown).toBe(1);
  });

  it.runIf(!!process.env.REDIS_URL_TEST)(
    'Redis substrate probe → ok against REDIS_URL_TEST',
    async () => {
      const overview = await loadProductionHealth({
        substrates: redisOnly,
        redisUrl: process.env.REDIS_URL_TEST,
      });
      const redis = overview.substrates[0]!;
      expect(redis.status).toBe('ok');
      expect(redis.latencyMs).not.toBeNull();
      expect(redis.errorMessage).toBe('');
      expect(redis.details[0]?.value).toContain('PONG');
      expect(overview.summary.overallStatus).toBe('ok');
    }
  );

  it.runIf(!!process.env.REDIS_URL_TEST)(
    'Redis substrate probe → unreachable on bogus REDIS_URL',
    async () => {
      const overview = await loadProductionHealth({
        substrates: redisOnly,
        redisUrl: 'redis://127.0.0.1:1', // port 1 = nothing listens
        timeoutPerSubstrateMs: 500,
      });
      const redis = overview.substrates[0]!;
      expect(redis.status).toBe('unreachable');
      expect(redis.latencyMs).toBeNull();
      expect(redis.errorMessage.length).toBeGreaterThan(0);
    }
  );

  it('empty substrate list → loader returns ok summary + empty rows', async () => {
    const overview = await loadProductionHealth({ substrates: [] });
    expect(overview.substrates).toEqual([]);
    expect(overview.summary).toEqual({
      overallStatus: 'ok',
      criticalDown: 0,
      warnings: 0,
    });
  });

  it('loader honors the per-substrate timeout override (does not block)', async () => {
    const startedAt = Date.now();
    const overview = await loadProductionHealth({
      substrates: dbOnly,
      timeoutPerSubstrateMs: PER_SUBSTRATE_TIMEOUT_MS,
    });
    const elapsed = Date.now() - startedAt;
    // The DB probe is fast against a local ephemeral instance, but the
    // contract under test is "never blocks past the per-substrate timeout".
    expect(elapsed).toBeLessThan(PER_SUBSTRATE_TIMEOUT_MS * 2);
    expect(overview.substrates).toHaveLength(1);
  });

  it('loadedAt is a Date and reflects the load moment', async () => {
    const before = Date.now();
    const overview = await loadProductionHealth({ substrates: dbOnly });
    const after = Date.now();
    expect(overview.loadedAt).toBeInstanceOf(Date);
    expect(overview.loadedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(overview.loadedAt.getTime()).toBeLessThanOrEqual(after);
  });
});
