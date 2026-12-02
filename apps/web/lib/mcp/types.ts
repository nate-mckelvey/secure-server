/**
 * apps/web/lib/mcp/types.ts
 *
 * Shared types + helpers for the MCP tool registries (/api/mcp and
 * /api/mcp/builder). Dependency-free so tool modules can import it.
 */

// JSON-RPC 2.0 error codes.
export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;

/** Per-call context the route resolves from the JSON-RPC arguments. */
export interface ToolContext {
  workspaceId: number;
  agentTemplateId: number;
  chatSessionId: number | null;
  callerIp: string | null;
}

/**
 * The result of a tool handler. `ok:true` carries an MCP `tools/call` result
 * (a `content` array + `isError` flag); `ok:false` maps to a JSON-RPC error.
 */
export type ToolCallResult =
  | { ok: true; result: { content: Array<{ type: 'text'; text: string }>; isError: boolean } }
  | { ok: false; code: number; message: string };

/** A tool handler: validated args + context → structured result. Never throws. */
export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolContext
) => Promise<ToolCallResult>;

/** Wrap a structured payload as a single-text-block MCP tool result. */
export function jsonToolResult(payload: unknown, isError: boolean): ToolCallResult {
  return {
    ok: true,
    result: { content: [{ type: 'text', text: JSON.stringify(payload) }], isError },
  };
}

/** JSON-RPC invalid-params failure. */
export function invalidParams(message: string): ToolCallResult {
  return { ok: false, code: JSONRPC_INVALID_PARAMS, message };
}

export function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

/** Coerce the optional chat_session_id arg (positive int or null). */
export function coerceChatSessionId(raw: unknown): number | null | 'invalid' {
  if (raw === undefined || raw === null) return null;
  return isPositiveInt(raw) ? raw : 'invalid';
}

/** Require a non-empty trimmed string arg, optionally capped at `max` characters. */
export function requireString(raw: unknown, max?: number): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const value = raw.trim();
  return max === undefined ? value : value.slice(0, max);
}

/** A positive integer arg, given as a number or a numeric string; null otherwise. */
export function positiveIntArg(raw: unknown): number | null {
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  return isPositiveInt(n) ? n : null;
}
