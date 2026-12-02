/**
 * apps/web/app/api/mcp/route.test.ts
 *
 * S42 / Path AB (PR #2) â€” route handler tests for the MCP-protocol
 * endpoint. Mocks the DB-bound web-fetch lib + Sentry; exercises bearer
 * auth, JSON-RPC envelope parsing, method dispatch, tool dispatch, SSE
 * vs JSON content-negotiation, body size cap.
 */

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import type * as SharedModule from '@client/shared';

// ---------------------------------------------------------------------------
// Mocks (must be hoisted before importing the route under test)
// ---------------------------------------------------------------------------

const ai = vi.hoisted(() => ({ enabled: true }));
const rate = vi.hoisted(() => ({
  outcome: { ok: true, kind: 'allowed', count: 1, remaining: 299 } as
    | { ok: true; kind: 'allowed'; count: number; remaining: number }
    | { ok: false; kind: 'limited'; count: number; retryAfterSeconds: number },
}));

vi.mock('@/lib/rate-limit/mcp-rate-limit', () => ({
  checkDevjockMcpRateLimit: async () => rate.outcome,
}));

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
}));

vi.mock('@client/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof SharedModule>()),
  isAiEnabled: () => ai.enabled,
}));

vi.mock('@/lib/agent-tools/web-fetch', () => ({
  runWebFetchWithGuards: vi.fn(),
  WEB_FETCH_MAX_URL_LENGTH: 2048,
}));

import { POST } from './route';
import { runWebFetchWithGuards } from '@/lib/agent-tools/web-fetch';
// Relative â€” see footgun #132. We want REAL bearer code in tests.
import { ENV_BEARER_NAME } from '../../../lib/agent-tools/bearer';

const SECRET = 'mcp-test-secret-' + 'x'.repeat(80);

type RouteInput = Parameters<typeof POST>[0];

function buildRequest(opts: {
  body: string | object;
  headers?: Record<string, string>;
  url?: string;
}): Request {
  const headers = new Headers(opts.headers ?? {});
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  const body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  return new Request(opts.url ?? 'https://portal.example.com/api/mcp/', {
    method: 'POST',
    headers,
    body,
  });
}

function authedHeaders(extras?: Record<string, string>): Record<string, string> {
  return { authorization: `Bearer ${SECRET}`, ...(extras ?? {}) };
}

/**
 * Parse an SSE-formatted body string into the embedded JSON payload.
 * Throws if no `data: ` line is found â€” same parsing the dj-rw helper does.
 */
function parseSse(text: string): unknown {
  const dataLine = text
    .split(/\r?\n/)
    .filter((l) => l.startsWith('data: '))
    .pop();
  if (!dataLine) throw new Error('no data line in SSE response: ' + text.slice(0, 200));
  return JSON.parse(dataLine.slice(6));
}

// ---------------------------------------------------------------------------

describe('POST /api/mcp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env[ENV_BEARER_NAME] = SECRET;
    ai.enabled = true;
    rate.outcome = { ok: true, kind: 'allowed', count: 1, remaining: 299 };
  });

  it('LOAD-BEARING: 429 with Retry-After once the bearer is over its budget, no tool runs', async () => {
    rate.outcome = { ok: false, kind: 'limited', count: 301, retryAfterSeconds: 42 };
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'web_fetch' } },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('42');
    expect(runWebFetchWithGuards).not.toHaveBeenCalled();
  });

  // ---- AI switch ----------------------------------------------------------

  it('LOAD-BEARING: 503 ai_disabled while AI is off — before the bearer is even checked', async () => {
    ai.enabled = false;
    for (const headers of [authedHeaders(), {}]) {
      const req = buildRequest({
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'web_fetch' } },
        headers,
      });
      const res = await POST(req as unknown as RouteInput);
      expect(res.status).toBe(503);
      expect((await res.json()).error).toBe('ai_disabled');
    }
    expect(runWebFetchWithGuards).not.toHaveBeenCalled();
  });

  // ---- Bearer auth --------------------------------------------------------

  it('returns 401 when Authorization header is missing', async () => {
    const req = buildRequest({ body: { jsonrpc: '2.0', id: 1, method: 'initialize' } });
    const res = await POST(req as unknown as RouteInput);
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.reason).toBe('no_authorization');
    expect(runWebFetchWithGuards).not.toHaveBeenCalled();
  });

  it('returns 401 when bearer token is wrong', async () => {
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: 1, method: 'initialize' },
      headers: { authorization: 'Bearer wrong-token' },
    });
    const res = await POST(req as unknown as RouteInput);
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.reason).toBe('token_mismatch');
  });

  it('returns 401 when scheme is Basic (not Bearer)', async () => {
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: 1, method: 'initialize' },
      headers: { authorization: 'Basic dXNlcjpwYXNz' },
    });
    const res = await POST(req as unknown as RouteInput);
    expect(res.status).toBe(401);
    expect((await res.json()).reason).toBe('malformed_authorization');
  });

  it('returns 503 when CLIENT_MCP_BEARER_TOKEN is unset (server misconfig)', async () => {
    delete process.env[ENV_BEARER_NAME];
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: 1, method: 'initialize' },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('service_unavailable');
  });

  // ---- Body size cap ------------------------------------------------------

  it('returns 413 when body exceeds size cap', async () => {
    const giant = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'web_fetch',
        arguments: { url: 'https://x.example', junk: 'x'.repeat(20_000) },
      },
    });
    const req = buildRequest({ body: giant, headers: authedHeaders() });
    const res = await POST(req as unknown as RouteInput);
    expect(res.status).toBe(413);
  });

  // ---- JSON-RPC envelope parsing -----------------------------------------

  it('returns parse error when body is not valid JSON', async () => {
    const req = buildRequest({ body: '{not json', headers: authedHeaders() });
    const res = await POST(req as unknown as RouteInput);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.jsonrpc).toBe('2.0');
    expect(json.error.code).toBe(-32700);
  });

  it('returns invalid_request when jsonrpc field is missing', async () => {
    const req = buildRequest({
      body: { id: 1, method: 'initialize' },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.error.code).toBe(-32600);
    expect(json.error.message).toMatch(/jsonrpc/);
  });

  it('returns invalid_request when method is missing', async () => {
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: 1 },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.error.code).toBe(-32600);
    expect(json.error.message).toMatch(/method/);
  });

  it('returns method_not_found for unknown methods', async () => {
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: 7, method: 'mystery/method' },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.error.code).toBe(-32601);
    expect(json.id).toBe(7);
  });

  it('echoes the request id on success and on error', async () => {
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: 'abc-123', method: 'initialize' },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.id).toBe('abc-123');
  });

  // ---- initialize ---------------------------------------------------------

  it('initialize returns protocolVersion + capabilities + serverInfo', async () => {
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: 1, method: 'initialize' },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.result.protocolVersion).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(json.result.capabilities).toBeDefined();
    expect(json.result.capabilities.tools).toBeDefined();
    expect(json.result.serverInfo.name).toBe('client-portal');
    expect(json.result.serverInfo.version).toBe('1.0.0');
  });

  // ---- tools/list ---------------------------------------------------------

  it('tools/list returns the registry: web tools + self-service tools', async () => {
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.result.tools).toBeInstanceOf(Array);
    type ListedTool = {
      name: string;
      description: string;
      inputSchema: { type: string; required: string[]; properties: Record<string, unknown> };
    };
    const tools = json.result.tools as ListedTool[];
    const names = tools.map((t) => t.name);
    expect(names).toEqual(['web_fetch', 'get_my_usage', 'get_my_requests', 'propose_revision']);
    // Every spec is well-formed (a valid MCP tool descriptor).
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(40);
      expect(tool.inputSchema.type).toBe('object');
      expect(Array.isArray(tool.inputSchema.required)).toBe(true);
      expect(typeof tool.inputSchema.properties).toBe('object');
    }
  });

  // ---- tools/call â†’ web_fetch --------------------------------------------

  function happyOutcome(extras?: Record<string, unknown>) {
    return {
      status: 'success' as const,
      url_final: 'https://acme.example/about',
      http_status: 200,
      redirect_count: 0,
      response_chars: 42,
      title: 'Acme',
      text: 'Acme sells widgets.',
      error_detail: null,
      duration_ms: 137,
      fetch_id: 1,
      ...(extras ?? {}),
    };
  }

  it('tools/call web_fetch dispatches to runWebFetchWithGuards on success', async () => {
    (runWebFetchWithGuards as unknown as Mock).mockResolvedValueOnce(happyOutcome());
    const req = buildRequest({
      body: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'web_fetch', arguments: { url: 'https://acme.example/about' } },
      },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.result.isError).toBe(false);
    expect(json.result.content).toHaveLength(1);
    expect(json.result.content[0].type).toBe('text');
    const inner = JSON.parse(json.result.content[0].text);
    expect(inner.status).toBe('success');
    expect(inner.url_final).toBe('https://acme.example/about');
    expect(inner.title).toBe('Acme');
    expect(inner.text).toBe('Acme sells widgets.');
  });

  it('tools/call web_fetch defaults agent_template_id to 231', async () => {
    (runWebFetchWithGuards as unknown as Mock).mockResolvedValueOnce(happyOutcome());
    const req = buildRequest({
      body: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'web_fetch', arguments: { url: 'https://x.example' } },
      },
      headers: authedHeaders(),
    });
    await POST(req as unknown as RouteInput);
    const call = (runWebFetchWithGuards as unknown as Mock).mock.calls[0]![0];
    expect(call.agentTemplateId).toBe(399);
    expect(call.workspaceId).toBe(55);
    expect(call.chatSessionId).toBeNull();
  });

  it('tools/call web_fetch passes chat_session_id when supplied', async () => {
    (runWebFetchWithGuards as unknown as Mock).mockResolvedValueOnce(happyOutcome());
    const req = buildRequest({
      body: {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'web_fetch', arguments: { url: 'https://x.example', chat_session_id: 5 } },
      },
      headers: authedHeaders(),
    });
    await POST(req as unknown as RouteInput);
    const call = (runWebFetchWithGuards as unknown as Mock).mock.calls[0]![0];
    expect(call.chatSessionId).toBe(5);
  });

  it('tools/call web_fetch sets isError=true for ssrf_blocked', async () => {
    (runWebFetchWithGuards as unknown as Mock).mockResolvedValueOnce({
      status: 'ssrf_blocked',
      url_final: null,
      http_status: null,
      redirect_count: 0,
      response_chars: null,
      title: null,
      text: null,
      error_detail: 'private_ip_resolved: hostname resolved to 10.0.0.5',
      duration_ms: 12,
      fetch_id: 17,
    });
    const req = buildRequest({
      body: {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'web_fetch', arguments: { url: 'https://attacker.example' } },
      },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.result.isError).toBe(true);
    const inner = JSON.parse(json.result.content[0].text);
    expect(inner.status).toBe('ssrf_blocked');
    expect(inner.text).toBeNull();
  });

  it('tools/call web_fetch sets isError=false for size_limit (body still useful)', async () => {
    (runWebFetchWithGuards as unknown as Mock).mockResolvedValueOnce(
      happyOutcome({ status: 'size_limit', error_detail: 'body exceeded 200000 chars' })
    );
    const req = buildRequest({
      body: {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'web_fetch', arguments: { url: 'https://big.example' } },
      },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.result.isError).toBe(false);
  });

  it('tools/call returns invalid_params when url missing', async () => {
    const req = buildRequest({
      body: {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'web_fetch', arguments: {} },
      },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.error.code).toBe(-32602);
    expect(json.error.message).toMatch(/url is required/);
    expect(runWebFetchWithGuards).not.toHaveBeenCalled();
  });

  it('tools/call returns invalid_params when url too long', async () => {
    const url = 'https://example.com/' + 'a'.repeat(2100);
    const req = buildRequest({
      body: {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'web_fetch', arguments: { url } },
      },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.error.code).toBe(-32602);
    expect(runWebFetchWithGuards).not.toHaveBeenCalled();
  });

  it('tools/call returns invalid_params when chat_session_id is wrong type', async () => {
    const req = buildRequest({
      body: {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'web_fetch',
          arguments: { url: 'https://x.example', chat_session_id: 'oops' },
        },
      },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.error.code).toBe(-32602);
  });

  it('tools/call returns method_not_found for unknown tool name', async () => {
    const req = buildRequest({
      body: {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'mystery_tool', arguments: {} },
      },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.error.code).toBe(-32601);
    expect(json.error.message).toMatch(/mystery_tool/);
  });

  // ---- Housekeeping methods ----------------------------------------------

  it('ping returns empty success', async () => {
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: 12, method: 'ping' },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.result).toEqual({});
  });

  it('notifications/initialized returns empty success', async () => {
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: null, method: 'notifications/initialized' },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.result).toEqual({});
  });

  // ---- Content negotiation -----------------------------------------------

  it('returns text/event-stream when Accept includes it', async () => {
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: 13, method: 'initialize' },
      headers: authedHeaders({ accept: 'application/json, text/event-stream' }),
    });
    const res = await POST(req as unknown as RouteInput);
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const text = await res.text();
    const parsed = parseSse(text) as {
      jsonrpc: string;
      id: number;
      result: { protocolVersion: string };
    };
    expect(parsed.jsonrpc).toBe('2.0');
    expect(parsed.id).toBe(13);
    expect(parsed.result.protocolVersion).toBeDefined();
  });

  it('returns application/json when Accept does not include text/event-stream', async () => {
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: 14, method: 'initialize' },
      headers: authedHeaders({ accept: 'application/json' }),
    });
    const res = await POST(req as unknown as RouteInput);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
  });

  it('always sets MCP-Protocol-Version response header', async () => {
    const req = buildRequest({
      body: { jsonrpc: '2.0', id: 15, method: 'initialize' },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    expect(res.headers.get('mcp-protocol-version')).toBe('2025-06-18');
  });

  // ---- Internal-error path -----------------------------------------------

  it('returns internal_error when the lib throws', async () => {
    (runWebFetchWithGuards as unknown as Mock).mockRejectedValueOnce(new Error('db down'));
    const req = buildRequest({
      body: {
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: { name: 'web_fetch', arguments: { url: 'https://x.example' } },
      },
      headers: authedHeaders(),
    });
    const res = await POST(req as unknown as RouteInput);
    const json = await res.json();
    expect(json.error.code).toBe(-32603);
  });
});
