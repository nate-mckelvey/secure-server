/**
 * apps/web/lib/mcp/jsonrpc.test.ts
 *
 * The shared MCP transport behind /api/mcp and /api/mcp/builder: envelope
 * validation, method handling, response framing, body limits and the
 * internal-error path. The routes' own auth / rate-limit / tool behaviour
 * is covered in app/api/mcp/route.test.ts and lib/builder-mcp/rpc.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));

import * as Sentry from '@sentry/nextjs';

import {
  MCP_PROTOCOL_VERSION,
  dispatchMcpMethod,
  serveMcpRequest,
  type McpServer,
} from './jsonrpc';

const callTool = vi.fn();
const SERVER: McpServer = {
  serverInfo: { name: 'test-server', version: '0.0.1' },
  tools: [{ name: 'echo' }],
  callTool: (name, args) => callTool(name, args),
};

beforeEach(() => {
  vi.clearAllMocks();
  callTool.mockResolvedValue({
    ok: true,
    result: { content: [{ type: 'text', text: 'hi' }], isError: false },
  });
});

function request(body: string, headers: Record<string, string> = {}): NextRequest {
  return new Request('https://portal.test/api/mcp', {
    method: 'POST',
    headers,
    body,
  }) as unknown as NextRequest;
}

describe('dispatchMcpMethod', () => {
  it('rejects non-object envelopes and arrays (batches are not supported)', async () => {
    for (const env of [null, 'x', 42, [{ jsonrpc: '2.0', id: 1, method: 'ping' }]]) {
      await expect(dispatchMcpMethod(env, SERVER)).resolves.toMatchObject({
        id: null,
        error: { code: -32600 },
      });
    }
  });

  it('rejects a wrong jsonrpc version or a missing method, echoing the id', async () => {
    await expect(dispatchMcpMethod({ id: 3, method: 'ping' }, SERVER)).resolves.toMatchObject({
      id: 3,
      error: { code: -32600, message: expect.stringMatching(/jsonrpc/) },
    });
    await expect(dispatchMcpMethod({ jsonrpc: '2.0', id: 'a' }, SERVER)).resolves.toMatchObject({
      id: 'a',
      error: { code: -32600, message: expect.stringMatching(/method/) },
    });
  });

  it('drops an id that is neither string nor number', async () => {
    await expect(
      dispatchMcpMethod({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }, SERVER)
    ).resolves.toEqual({ jsonrpc: '2.0', id: null, result: {} });
  });

  it('answers initialize, tools/list, ping and notifications/initialized', async () => {
    await expect(
      dispatchMcpMethod({ jsonrpc: '2.0', id: 1, method: 'initialize' }, SERVER)
    ).resolves.toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER.serverInfo,
      },
    });
    await expect(
      dispatchMcpMethod({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, SERVER)
    ).resolves.toMatchObject({ result: { tools: SERVER.tools } });
    for (const method of ['ping', 'notifications/initialized']) {
      await expect(
        dispatchMcpMethod({ jsonrpc: '2.0', id: 4, method }, SERVER)
      ).resolves.toMatchObject({ result: {} });
    }
    expect(callTool).not.toHaveBeenCalled();
  });

  it('reports unknown methods as method-not-found', async () => {
    await expect(
      dispatchMcpMethod({ jsonrpc: '2.0', id: 5, method: 'resources/list' }, SERVER)
    ).resolves.toMatchObject({ id: 5, error: { code: -32601 } });
  });

  it('tools/call requires a tool name', async () => {
    for (const params of [undefined, 'x', {}, { name: '' }, { name: 7 }]) {
      await expect(
        dispatchMcpMethod({ jsonrpc: '2.0', id: 6, method: 'tools/call', params }, SERVER)
      ).resolves.toMatchObject({ error: { code: -32602 } });
    }
    expect(callTool).not.toHaveBeenCalled();
  });

  it('tools/call passes object arguments through and coerces anything else to {}', async () => {
    await dispatchMcpMethod(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'echo', arguments: { a: 1 } },
      },
      SERVER
    );
    expect(callTool).toHaveBeenLastCalledWith('echo', { a: 1 });
    await dispatchMcpMethod(
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'echo', arguments: [1] } },
      SERVER
    );
    expect(callTool).toHaveBeenLastCalledWith('echo', {});
  });

  it("maps the server's tool result onto result / error", async () => {
    const call = { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'echo' } };
    await expect(dispatchMcpMethod(call, SERVER)).resolves.toMatchObject({
      id: 9,
      result: { isError: false },
    });
    callTool.mockResolvedValueOnce({ ok: false, code: -32601, message: 'unknown tool: echo' });
    await expect(dispatchMcpMethod(call, SERVER)).resolves.toMatchObject({
      id: 9,
      error: { code: -32601, message: 'unknown tool: echo' },
    });
  });
});

describe('serveMcpRequest', () => {
  const ok = { jsonrpc: '2.0', id: 1, method: 'ping' };
  const dispatch = (envelope: unknown) => dispatchMcpMethod(envelope, SERVER);

  it('answers as JSON with the protocol header, or as SSE when accepted', async () => {
    const json = await serveMcpRequest(request(JSON.stringify(ok)), {
      maxBodyBytes: 1024,
      component: 'test',
      dispatch,
    });
    expect(json.status).toBe(200);
    expect(json.headers.get('mcp-protocol-version')).toBe(MCP_PROTOCOL_VERSION);
    await expect(json.json()).resolves.toEqual({ jsonrpc: '2.0', id: 1, result: {} });

    const sse = await serveMcpRequest(
      request(JSON.stringify(ok), { accept: 'application/json, text/event-stream' }),
      { maxBodyBytes: 1024, component: 'test', dispatch }
    );
    expect(sse.headers.get('content-type')).toBe('text/event-stream');
    expect(await sse.text()).toBe(
      `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })}\n\n`
    );
  });

  it('refuses an oversized body with 413 and never dispatches', async () => {
    const spy = vi.fn(dispatch);
    const res = await serveMcpRequest(request('x'.repeat(2048)), {
      maxBodyBytes: 1024,
      component: 'test',
      dispatch: spy,
    });
    expect(res.status).toBe(413);
    expect(spy).not.toHaveBeenCalled();
  });

  it('answers invalid JSON with a parse error, without running beforeDispatch', async () => {
    const before = vi.fn(async () => undefined);
    const res = await serveMcpRequest(request('{nope'), {
      maxBodyBytes: 1024,
      component: 'test',
      dispatch,
      beforeDispatch: before,
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ id: null, error: { code: -32700 } });
    expect(before).not.toHaveBeenCalled();
  });

  it('runs beforeDispatch once the body parses; its failure is reported, not fatal', async () => {
    const before = vi.fn(async () => {
      throw new Error('touch failed');
    });
    const res = await serveMcpRequest(request(JSON.stringify(ok)), {
      maxBodyBytes: 1024,
      component: 'test',
      dispatch,
      beforeDispatch: before,
    });
    expect(before).toHaveBeenCalledOnce();
    await expect(res.json()).resolves.toMatchObject({ result: {} });
    expect(Sentry.captureException).toHaveBeenCalledOnce();
  });

  it('turns a throw during dispatch into a generic internal error that echoes the id', async () => {
    callTool.mockRejectedValueOnce(new Error('db password is hunter2'));
    const res = await serveMcpRequest(
      request(
        JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'echo' } })
      ),
      { maxBodyBytes: 1024, component: 'test', dispatch }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      jsonrpc: '2.0',
      id: 12,
      error: { code: -32603, message: 'internal error' },
    });
    expect(Sentry.captureException).toHaveBeenCalledOnce();
  });
});
