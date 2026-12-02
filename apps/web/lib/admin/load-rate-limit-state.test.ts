/**
 * apps/web/lib/admin/load-rate-limit-state.test.ts
 *
 * S99 — coverage for the rate-limit section loader (/admin/production-health).
 * Asserts:
 *   - SCAN iterates with the canonical MATCH+COUNT pattern.
 *   - GET + TTL pipelined for collected keys.
 *   - 4 status outcomes: ok / redis_unconfigured / redis_unreachable / scan_truncated.
 *   - Truncation triggers when key count exceeds maxKeys.
 *   - Race with key eviction (GET returns null) is silently dropped.
 *   - Stable sort by prefix then by key.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import type { Redis } from 'ioredis';

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
}));

import {
  loadRateLimitState,
  RATE_LIMIT_KEY_PREFIXES,
  __buildKeyPrefixForTests,
} from './load-rate-limit-state';

function makeMockRedis(opts: {
  scan?: (
    cursor: string,
    match: string,
    matchPattern: string,
    count: string,
    countN: number
  ) => Promise<[string, string[]]>;
  pipeline?: () => { get: () => unknown; ttl: () => unknown; exec: () => unknown };
}): Redis {
  const scanFn =
    opts.scan ??
    ((_cursor: string, _match: string, _matchPattern: string, _count: string, _countN: number) =>
      Promise.resolve(['0', []] as [string, string[]]));
  return {
    scan: vi.fn(scanFn),
    pipeline:
      opts.pipeline ??
      (() => {
        const cmds: Array<[Error | null, unknown]> = [];
        const chain = {
          get: (_k: string) => {
            cmds.push([null, '3']);
            return chain;
          },
          ttl: (_k: string) => {
            cmds.push([null, 1200]);
            return chain;
          },
          exec: async () => cmds,
        };
        return chain;
      }),
  } as unknown as Redis;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('loadRateLimitState — status outcomes', () => {
  it('redis_unconfigured when client explicitly null', async () => {
    const result = await loadRateLimitState({ client: null });
    expect(result.status).toBe('redis_unconfigured');
    expect(result.rows).toEqual([]);
    expect(result.scannedKeys).toBe(0);
  });

  it('ok with no keys when SCAN returns empty across all prefixes', async () => {
    const client = makeMockRedis({});
    const result = await loadRateLimitState({ client });
    expect(result.status).toBe('ok');
    expect(result.rows).toEqual([]);
    expect(result.scannedKeys).toBe(0);
    // One SCAN per prefix.
    expect(client.scan).toHaveBeenCalledTimes(RATE_LIMIT_KEY_PREFIXES.length);
  });

  it('redis_unreachable + Sentry capture when SCAN throws', async () => {
    const Sentry = await import('@sentry/nextjs');
    const client = makeMockRedis({
      scan: () => {
        throw new Error('ECONNRESET');
      },
    });

    const result = await loadRateLimitState({ client });
    expect(result.status).toBe('redis_unreachable');
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it('redis_unreachable when pipeline.exec throws', async () => {
    const client = makeMockRedis({
      scan: async (cursor: string) => {
        if (cursor === '0') return ['0', ['per_ip_totp_regenerate_confirm:rate:203.0.0.0/16']];
        return ['0', []];
      },
      pipeline: () => {
        const chain = {
          get: () => chain,
          ttl: () => chain,
          exec: async () => {
            throw new Error('pipeline blew up');
          },
        };
        return chain;
      },
    });

    const result = await loadRateLimitState({ client });
    expect(result.status).toBe('redis_unreachable');
  });
});

describe('loadRateLimitState — key collection + sort', () => {
  it('collects keys + values + TTL across multiple prefixes + bucketizes prefix', async () => {
    const client = makeMockRedis({
      scan: async (_cursor, _match, pattern) => {
        if (pattern === 'force_reauth:rate:*') {
          return ['0', ['force_reauth:rate:user:42', 'force_reauth:rate:user:99']];
        }
        if (pattern === 'per_ip_totp_regenerate_confirm:rate:*') {
          return ['0', ['per_ip_totp_regenerate_confirm:rate:203.0.0.0/16']];
        }
        return ['0', []];
      },
      pipeline: () => {
        const cmds: Array<[Error | null, unknown]> = [];
        let i = 0;
        const values = ['3', 1200, '7', 800, '12', 60]; // value, ttl, value, ttl, value, ttl
        const chain = {
          get: () => {
            cmds.push([null, values[i++]]);
            return chain;
          },
          ttl: () => {
            cmds.push([null, values[i++]]);
            return chain;
          },
          exec: async () => cmds,
        };
        return chain;
      },
    });

    const result = await loadRateLimitState({ client });

    expect(result.status).toBe('ok');
    expect(result.rows).toHaveLength(3);

    // Sorted by prefix: 'force_reauth:rate:' < 'per_ip_totp_regenerate_confirm:rate:'.
    expect(result.rows[0]!.prefix).toBe('force_reauth:rate:');
    expect(result.rows[2]!.prefix).toBe('per_ip_totp_regenerate_confirm:rate:');

    // Per-key value + TTL fields populated
    const userKeyRow = result.rows.find((r) => r.key === 'force_reauth:rate:user:42');
    expect(userKeyRow).toBeDefined();
    expect(userKeyRow!.value).toBe('3');
    expect(userKeyRow!.ttlSeconds).toBe(1200);
  });

  it('drops rows where GET returns null (key evicted between SCAN + pipeline)', async () => {
    const client = makeMockRedis({
      scan: async (_cursor, _match, pattern) => {
        if (pattern === 'force_reauth:rate:*') {
          return ['0', ['force_reauth:rate:user:42', 'force_reauth:rate:user:99']];
        }
        return ['0', []];
      },
      pipeline: () => {
        const cmds: Array<[Error | null, unknown]> = [];
        const chain = {
          get: () => {
            cmds.push([null, cmds.length === 0 ? '3' : null]); // 2nd key evicted
            return chain;
          },
          ttl: () => {
            cmds.push([null, 1200]);
            return chain;
          },
          exec: async () => cmds,
        };
        return chain;
      },
    });

    const result = await loadRateLimitState({ client });
    expect(result.status).toBe('ok');
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.key).toBe('force_reauth:rate:user:42');
  });
});

describe('loadRateLimitState — prefix filter', () => {
  it('only SCANs the supplied prefix', async () => {
    const scanSpy = vi.fn(async () => ['0', []] as [string, string[]]);
    const client = makeMockRedis({ scan: scanSpy });

    await loadRateLimitState({
      client,
      prefixFilter: 'per_ip_totp_regenerate_confirm:rate:',
    });

    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(scanSpy).toHaveBeenCalledWith(
      '0',
      'MATCH',
      'per_ip_totp_regenerate_confirm:rate:*',
      'COUNT',
      100
    );
  });

  it('all prefixes (default) SCANs each in-scope prefix once when cursor returns 0 immediately', async () => {
    const scanSpy = vi.fn(async () => ['0', []] as [string, string[]]);
    const client = makeMockRedis({ scan: scanSpy });

    await loadRateLimitState({ client });

    expect(scanSpy).toHaveBeenCalledTimes(RATE_LIMIT_KEY_PREFIXES.length);
  });
});

describe('loadRateLimitState — truncation', () => {
  it('scan_truncated when collected keys exceed maxKeys', async () => {
    // 20 keys per scan iteration; maxKeys=10 forces truncation after first SCAN.
    const client = makeMockRedis({
      scan: async (_cursor, _match, pattern) => {
        if (pattern === 'force_reauth:rate:*') {
          const keys = Array.from({ length: 20 }, (_, i) => `force_reauth:rate:user:${i}`);
          return ['next-cursor', keys];
        }
        return ['0', []];
      },
      pipeline: () => {
        const cmds: Array<[Error | null, unknown]> = [];
        const chain = {
          get: () => {
            cmds.push([null, '1']);
            return chain;
          },
          ttl: () => {
            cmds.push([null, 60]);
            return chain;
          },
          exec: async () => cmds,
        };
        return chain;
      },
    });

    const result = await loadRateLimitState({ client, maxKeys: 10 });
    expect(result.status).toBe('scan_truncated');
    expect(result.rows).toHaveLength(10);
    expect(result.message).toContain('truncated');
  });
});

// ===========================================================================
// S122 — REDIS_KEY_PREFIX namespacing for Cloudways per-app ACL
//
// Mirrors the apps/web/lib/rate-limit/per-key.ts prefix contract so the
// admin observability surface SCANs the same namespaced keyspace producers
// write to. Drift between these two modules' prefix shapes would leave the
// rate-limit section silently empty even when Redis has data.
// ===========================================================================

describe('__buildKeyPrefixForTests / REDIS_KEY_PREFIX (S122)', () => {
  const originalPrefix = process.env.REDIS_KEY_PREFIX;

  beforeEach(() => {
    delete process.env.REDIS_KEY_PREFIX;
  });

  afterAll(() => {
    if (originalPrefix === undefined) {
      delete process.env.REDIS_KEY_PREFIX;
    } else {
      process.env.REDIS_KEY_PREFIX = originalPrefix;
    }
  });

  it('returns empty string when REDIS_KEY_PREFIX is unset (legacy / local dev)', () => {
    delete process.env.REDIS_KEY_PREFIX;
    expect(__buildKeyPrefixForTests()).toBe('');
  });

  it("returns '${REDIS_KEY_PREFIX}:' when set (prod Cloudways shape)", () => {
    process.env.REDIS_KEY_PREFIX = 'appuser123';
    expect(__buildKeyPrefixForTests()).toBe('appuser123:');
  });

  it('treats empty string as unset', () => {
    process.env.REDIS_KEY_PREFIX = '';
    expect(__buildKeyPrefixForTests()).toBe('');
  });
});
