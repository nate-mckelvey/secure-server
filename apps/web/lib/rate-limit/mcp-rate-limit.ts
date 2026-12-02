/**
 * apps/web/lib/rate-limit/mcp-rate-limit.ts
 *
 * Request budgets for the two MCP endpoints — thin delegates over
 * per-key.ts (the canonical shape; see its header).
 *
 *   builder MCP (/api/mcp/builder) — per personal key. Generous: a builder
 *     driving Claude through a workflow fires bursts of tool calls, but a
 *     leaked key must not get unlimited throughput.
 *   DevJock callback (/api/mcp)    — one budget for the shared bearer, so a
 *     runaway or prompt-injected agent cannot hammer the portal's tools.
 */

import type { Redis } from 'ioredis';

import { checkPerKeyRateLimit, type PerKeyRateLimitOutcome } from './per-key';

export const BUILDER_MCP_MAX_PER_MINUTE = 120;
export const DEVJOCK_MCP_MAX_PER_MINUTE = 300;
const WINDOW_SECONDS = 60;

export function checkBuilderMcpRateLimit(opts: {
  keyId: number;
  client?: Redis | null;
}): Promise<PerKeyRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: `builder_mcp:rate:key:${opts.keyId}`,
    maxPerWindow: BUILDER_MCP_MAX_PER_MINUTE,
    windowSeconds: WINDOW_SECONDS,
    sentryArea: 'builder_mcp_rate_limit',
    sentryExtra: { keyId: opts.keyId },
    client: opts.client,
  });
}

export function checkDevjockMcpRateLimit(
  opts: { client?: Redis | null } = {}
): Promise<PerKeyRateLimitOutcome> {
  return checkPerKeyRateLimit({
    key: 'devjock_mcp:rate:bearer',
    maxPerWindow: DEVJOCK_MCP_MAX_PER_MINUTE,
    windowSeconds: WINDOW_SECONDS,
    sentryArea: 'devjock_mcp_rate_limit',
    client: opts.client,
  });
}
