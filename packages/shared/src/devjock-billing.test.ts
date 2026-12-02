/**
 * DevJock billing-ledger usage capture.
 *
 * devjockChat's token/cost figures were a 4-chars/token + Haiku-pricing
 * heuristic; sampled drift vs DevJock's billing ledger was ~2.5× on input
 * tokens and wrong-direction on cost (sample chat 24248: est. 16,075 in /
 * $0.0168 vs real 40,176 in / $0.0116). These tests pin the replacement
 * contract:
 *
 *   - new_chat calls fetch GET /v1.0/billing/chat-token-usage?chat_id=N and
 *     return the REAL numbers (estimation_method 'devjock_billing');
 *   - resumed chats NEVER use the endpoint (it returns cumulative chat
 *     totals — attributing them to one call would overcount);
 *   - every failure mode fails OPEN to the char-based estimate;
 *   - all-zero totals (ledger row not yet written) fail open too;
 *   - DEVJOCK_BILLING_LOOKUP_DISABLED=1 is a hard kill-switch;
 *   - 3 consecutive failures open a cooldown breaker (no lookup latency
 *     on interactive surfaces during a billing-API outage).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { devjockChat, devjockChatTokenUsage, __resetDevjockBillingForTests } from './devjock';

const BILLING_URL_MARKER = '/v1.0/billing/chat-token-usage';

interface FetchLogEntry {
  url: string;
  kind: 'mcp' | 'billing';
}

const fetchLog: FetchLogEntry[] = [];

function mcpOkBody(): string {
  return JSON.stringify({
    id: 0,
    result: {
      content: [],
      structuredContent: { chat_id: 24248, model: 'google/gemini-3.1-flash-lite', message: 'ok' },
    },
  });
}

function billingOkBody(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    chat_id: 24248,
    message_count: 1,
    totals: {
      input_tokens: 40176,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      thinking_tokens: 0,
      output_tokens: 1060,
      total_tokens: 41236,
      duration_ms: 0,
      cost_usd: '0.01163400',
    },
    latest_model: 'google/gemini-3.1-flash-lite',
    latest_provider: 'openrouter',
    ...overrides,
  });
}

/** fetch stub routing MCP POSTs and billing GETs to configurable responses. */
function stubFetch(billing: { status: number; body: string } | 'ok'): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: unknown) => {
      const u = String(url);
      if (u.includes(BILLING_URL_MARKER)) {
        fetchLog.push({ url: u, kind: 'billing' });
        const resolved = billing === 'ok' ? { status: 200, body: billingOkBody() } : billing;
        return {
          ok: resolved.status >= 200 && resolved.status < 300,
          status: resolved.status,
          json: async () => JSON.parse(resolved.body) as unknown,
          text: async () => resolved.body,
        } as unknown as Response;
      }
      fetchLog.push({ url: u, kind: 'mcp' });
      return {
        ok: true,
        status: 200,
        text: async () => mcpOkBody(),
      } as unknown as Response;
    }) as unknown as typeof fetch
  );
}

function billingCalls(): number {
  return fetchLog.filter((e) => e.kind === 'billing').length;
}

beforeEach(() => {
  fetchLog.length = 0;
  process.env.DEVJOCK_BEARER_TOKEN = 'test-bearer';
  process.env.AI_PROVIDER = 'devjock';
  delete process.env.DEVJOCK_DISABLED;
  delete process.env.DEVJOCK_BILLING_LOOKUP_DISABLED;
  delete process.env.DEVJOCK_BILLING_API_URL;
  __resetDevjockBillingForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.DEVJOCK_BEARER_TOKEN;
  delete process.env.AI_PROVIDER;
  delete process.env.DEVJOCK_BILLING_LOOKUP_DISABLED;
  delete process.env.DEVJOCK_BILLING_API_URL;
});

describe('devjockChat billing-ledger enrichment', () => {
  it('returns REAL ledger numbers on a new_chat call', async () => {
    stubFetch('ok');
    const resp = await devjockChat({
      agent_id: 261,
      workspace_id: 49,
      message: 'hi',
      new_chat: true,
    });

    expect(billingCalls()).toBe(1);
    expect(fetchLog.find((e) => e.kind === 'billing')!.url).toContain('chat_id=24248');
    expect(resp.usage).toEqual({
      input_tokens: 40176,
      output_tokens: 1060,
      cost_usd: 0.011634,
      estimation_method: 'devjock_billing',
      total_tokens: 41236,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      thinking_tokens: 0,
    });
  });

  it('never queries the ledger for a resumed chat (cumulative totals would overcount)', async () => {
    stubFetch('ok');
    const resp = await devjockChat({
      agent_id: 259,
      workspace_id: 49,
      message: 'follow-up',
      chat_id: '24248',
    });

    expect(billingCalls()).toBe(0);
    expect(resp.usage.estimation_method).toBe('char_based');
  });

  it('fails open to the char-based estimate on a billing HTTP error', async () => {
    stubFetch({ status: 500, body: 'oops' });
    const resp = await devjockChat({
      agent_id: 261,
      workspace_id: 49,
      message: 'hi',
      new_chat: true,
    });

    expect(billingCalls()).toBe(1);
    expect(resp.usage.estimation_method).toBe('char_based');
    expect(resp.usage.input_tokens).toBe(Math.ceil('hi'.length / 4));
  });

  it('fails open when the ledger row is all zeros (not yet written)', async () => {
    stubFetch({
      status: 200,
      body: billingOkBody({
        totals: {
          input_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          thinking_tokens: 0,
          output_tokens: 0,
          total_tokens: 0,
          duration_ms: 0,
          cost_usd: '0.00000000',
        },
      }),
    });
    const resp = await devjockChat({
      agent_id: 261,
      workspace_id: 49,
      message: 'hi',
      new_chat: true,
    });

    expect(resp.usage.estimation_method).toBe('char_based');
    expect(resp.usage.cost_usd).toBeGreaterThan(0);
  });

  it('DEVJOCK_BILLING_LOOKUP_DISABLED=1 skips the lookup entirely', async () => {
    process.env.DEVJOCK_BILLING_LOOKUP_DISABLED = '1';
    stubFetch('ok');
    const resp = await devjockChat({
      agent_id: 261,
      workspace_id: 49,
      message: 'hi',
      new_chat: true,
    });

    expect(billingCalls()).toBe(0);
    expect(resp.usage.estimation_method).toBe('char_based');
  });

  it('opens the cooldown breaker after 3 consecutive failures', async () => {
    stubFetch({ status: 503, body: 'down' });
    for (let i = 0; i < 3; i++) {
      await devjockChat({ agent_id: 261, workspace_id: 49, message: 'hi', new_chat: true });
    }
    expect(billingCalls()).toBe(3);

    // 4th call: breaker open — no billing fetch at all.
    await devjockChat({ agent_id: 261, workspace_id: 49, message: 'hi', new_chat: true });
    expect(billingCalls()).toBe(3);
  });
});

describe('devjockChatTokenUsage', () => {
  it('parses the endpoint response (8-decimal cost string → number)', async () => {
    stubFetch('ok');
    const usage = await devjockChatTokenUsage(24248);

    expect(usage).toEqual({
      chat_id: 24248,
      message_count: 1,
      totals: {
        input_tokens: 40176,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        thinking_tokens: 0,
        output_tokens: 1060,
        total_tokens: 41236,
        duration_ms: 0,
        cost_usd: 0.011634,
      },
      latest_model: 'google/gemini-3.1-flash-lite',
      latest_provider: 'openrouter',
    });
  });

  it('returns null for a non-numeric or non-positive chat id without fetching', async () => {
    stubFetch('ok');
    expect(await devjockChatTokenUsage('')).toBeNull();
    expect(await devjockChatTokenUsage('abc')).toBeNull();
    expect(await devjockChatTokenUsage(0)).toBeNull();
    expect(billingCalls()).toBe(0);
  });

  it('honors DEVJOCK_BILLING_API_URL', async () => {
    process.env.DEVJOCK_BILLING_API_URL = 'https://billing.example.test/';
    stubFetch('ok');
    await devjockChatTokenUsage(7);

    expect(fetchLog.find((e) => e.kind === 'billing')!.url).toBe(
      'https://billing.example.test/v1.0/billing/chat-token-usage?chat_id=7'
    );
  });
});
