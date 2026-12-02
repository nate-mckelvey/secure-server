/**
 * apps/web/lib/mcp/jsonrpc.ts
 *
 * The JSON-RPC / MCP transport both MCP routes share — /api/mcp (DevJock's
 * callback, one shared bearer) and /api/mcp/builder (personal builder
 * keys). Each route keeps only what differs: its auth, its rate limit, its
 * tool set, and what happens around a tool call (the builder route audits
 * every call under the person).
 *
 *   readRpcBody          size-capped read (413 while streaming) + JSON parse
 *   dispatchMcpMethod    envelope validation + initialize / tools/list /
 *                        ping / tools/call
 *   rpcResponse          JSON or SSE framing, always 200 + MCP-Protocol-Version
 *   serveMcpRequest      the three above in order, with one internal-error path
 */

import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';

import { readBodyWithLimit } from './read-limited-body';
import {
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  type ToolCallResult,
} from './types';

export const MCP_PROTOCOL_VERSION = '2025-06-18';

export type JsonRpcId = string | number | null;

export type RpcEnvelope =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: unknown }
  | { jsonrpc: '2.0'; id: JsonRpcId; error: { code: number; message: string } };

export interface McpServer {
  serverInfo: { name: string; version: string };
  tools: readonly unknown[];
  /** Runs one tool; unknown names are the server's to report. */
  callTool(name: string, args: Record<string, unknown>): Promise<ToolCallResult>;
}

export function rpcSuccess(id: JsonRpcId, result: unknown): RpcEnvelope {
  return { jsonrpc: '2.0', id, result };
}

export function rpcFailure(id: JsonRpcId, code: number, message: string): RpcEnvelope {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/** The request id to echo: a string or number id, otherwise null. */
export function envelopeId(envelope: unknown): JsonRpcId {
  const id = (envelope as { id?: unknown } | null)?.id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

/** Validates the envelope and runs the method. Tool throws propagate. */
export async function dispatchMcpMethod(
  envelope: unknown,
  server: McpServer
): Promise<RpcEnvelope> {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return rpcFailure(null, JSONRPC_INVALID_REQUEST, 'envelope must be a JSON object');
  }
  const env = envelope as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const id = envelopeId(envelope);
  if (env.jsonrpc !== '2.0') {
    return rpcFailure(id, JSONRPC_INVALID_REQUEST, 'jsonrpc field must be "2.0"');
  }
  if (typeof env.method !== 'string' || env.method === '') {
    return rpcFailure(id, JSONRPC_INVALID_REQUEST, 'method is required');
  }

  switch (env.method) {
    case 'initialize':
      return rpcSuccess(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: server.serverInfo,
      });
    case 'tools/list':
      return rpcSuccess(id, { tools: server.tools });
    case 'ping':
    case 'notifications/initialized':
      return rpcSuccess(id, {});
    case 'tools/call':
      break;
    default:
      return rpcFailure(id, JSONRPC_METHOD_NOT_FOUND, `unknown method: ${env.method}`);
  }

  const params =
    env.params && typeof env.params === 'object'
      ? (env.params as { name?: unknown; arguments?: unknown })
      : {};
  if (typeof params.name !== 'string' || params.name === '') {
    return rpcFailure(id, JSONRPC_INVALID_PARAMS, 'tools/call.params.name required');
  }
  const args =
    params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? (params.arguments as Record<string, unknown>)
      : {};

  const result = await server.callTool(params.name, args);
  return result.ok ? rpcSuccess(id, result.result) : rpcFailure(id, result.code, result.message);
}

export function wantsSse(req: NextRequest): boolean {
  return (req.headers.get('accept') ?? '').toLowerCase().includes('text/event-stream');
}

/** Every JSON-RPC answer — success or error — is HTTP 200. */
export function rpcResponse(envelope: RpcEnvelope, acceptSse: boolean): NextResponse {
  if (acceptSse) {
    return new NextResponse(`event: message\ndata: ${JSON.stringify(envelope)}\n\n`, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      },
    });
  }
  return NextResponse.json(envelope, {
    status: 200,
    headers: { 'MCP-Protocol-Version': MCP_PROTOCOL_VERSION },
  });
}

export type ReadRpcBodyResult =
  | { ok: true; envelope: unknown }
  | { ok: false; response: NextResponse };

/** Size-capped read + JSON parse; a failure carries the response to send. */
export async function readRpcBody(
  req: NextRequest,
  maxBytes: number,
  acceptSse: boolean
): Promise<ReadRpcBodyResult> {
  const body = await readBodyWithLimit(req, maxBytes);
  if (!body.ok && body.reason === 'too_large') {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'payload_too_large', detail: `body exceeds ${maxBytes} bytes` },
        { status: 413 }
      ),
    };
  }
  if (!body.ok) {
    return {
      ok: false,
      response: rpcResponse(
        rpcFailure(null, JSONRPC_PARSE_ERROR, 'failed to read body'),
        acceptSse
      ),
    };
  }
  try {
    return { ok: true, envelope: JSON.parse(body.text) };
  } catch {
    return {
      ok: false,
      response: rpcResponse(rpcFailure(null, JSONRPC_PARSE_ERROR, 'invalid JSON'), acceptSse),
    };
  }
}

/**
 * Body → dispatch → response for an already authenticated, rate-checked
 * request. `beforeDispatch` runs once the body parsed (e.g. stamping a
 * key's last use). Anything thrown during dispatch is reported to Sentry
 * and answered as a generic JSON-RPC internal error.
 */
export async function serveMcpRequest(
  req: NextRequest,
  opts: {
    maxBodyBytes: number;
    component: string;
    dispatch: (envelope: unknown) => Promise<RpcEnvelope>;
    beforeDispatch?: () => Promise<void>;
  }
): Promise<NextResponse> {
  const acceptSse = wantsSse(req);
  const body = await readRpcBody(req, opts.maxBodyBytes, acceptSse);
  if (!body.ok) return body.response;

  if (opts.beforeDispatch) {
    try {
      await opts.beforeDispatch();
    } catch (err) {
      Sentry.captureException(err, {
        tags: { component: opts.component, stage: 'before-dispatch' },
      });
    }
  }

  try {
    return rpcResponse(await opts.dispatch(body.envelope), acceptSse);
  } catch (err) {
    const method = String((body.envelope as { method?: unknown } | null)?.method ?? 'unknown');
    console.error(
      `[${opts.component}.dispatch.error]`,
      'method=' + method,
      'msg=' + (err instanceof Error ? err.message : String(err))
    );
    Sentry.captureException(err, {
      tags: { component: opts.component, stage: 'dispatch', method },
    });
    return rpcResponse(
      rpcFailure(envelopeId(body.envelope), JSONRPC_INTERNAL_ERROR, 'internal error'),
      acceptSse
    );
  }
}
