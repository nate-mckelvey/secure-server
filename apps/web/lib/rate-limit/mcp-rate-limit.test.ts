/**
 * apps/web/lib/rate-limit/mcp-rate-limit.test.ts
 *
 * The MCP budgets: per builder key (keys never share a bucket) and one for
 * the DevJock bearer.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));

import {
  BUILDER_MCP_MAX_PER_MINUTE,
  DEVJOCK_MCP_MAX_PER_MINUTE,
  checkBuilderMcpRateLimit,
  checkDevjockMcpRateLimit,
} from './mcp-rate-limit';
import { __resetMemoryRateLimitForTests } from './per-key';

beforeEach(() => __resetMemoryRateLimitForTests());

describe('MCP rate limits', () => {
  it('limits one builder key past its budget without touching another key', async () => {
    for (let i = 0; i < BUILDER_MCP_MAX_PER_MINUTE; i++) {
      expect((await checkBuilderMcpRateLimit({ keyId: 1, client: null })).ok).toBe(true);
    }
    expect(await checkBuilderMcpRateLimit({ keyId: 1, client: null })).toMatchObject({
      ok: false,
      kind: 'limited',
    });
    expect((await checkBuilderMcpRateLimit({ keyId: 2, client: null })).ok).toBe(true);
  });

  it('limits the DevJock bearer past its budget', async () => {
    for (let i = 0; i < DEVJOCK_MCP_MAX_PER_MINUTE; i++) {
      await checkDevjockMcpRateLimit({ client: null });
    }
    expect((await checkDevjockMcpRateLimit({ client: null })).ok).toBe(false);
  });
});
