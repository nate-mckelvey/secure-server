/**
 * apps/web/lib/builder-mcp/rpc.ts
 *
 * JSON-RPC dispatch for /api/mcp/builder, for an ALREADY-authenticated
 * caller. The envelope and method handling are the shared MCP transport
 * (lib/mcp/jsonrpc.ts); what is builder-specific is the tool set and the
 * audit: every tools/call — success, tool error, or unknown tool — writes
 * one `builder_mcp.tool_call` audit row naming the person, the key, the tool
 * and the argument NAMES (never their values: messages and confirmations
 * can carry business data).
 */

import { dispatchMcpMethod, type RpcEnvelope } from '@/lib/mcp/jsonrpc';
import { JSONRPC_INTERNAL_ERROR, type ToolCallResult } from '@/lib/mcp/types';

import type { BuilderMcpCaller } from './authenticate';
import { BUILDER_TOOL_SPECS, callBuilderTool, type BuilderToolDeps } from './tools';

export type { RpcEnvelope };

const SERVER_INFO = { name: 'client-portal-builder', version: '1.0.0' };

export async function dispatchBuilderRpc(
  envelope: unknown,
  caller: BuilderMcpCaller,
  deps: BuilderToolDeps
): Promise<RpcEnvelope> {
  return dispatchMcpMethod(envelope, {
    serverInfo: SERVER_INFO,
    tools: BUILDER_TOOL_SPECS,
    callTool: (name, args) => auditedBuilderCall(name, args, caller, deps),
  });
}

async function auditedBuilderCall(
  name: string,
  args: Record<string, unknown>,
  caller: BuilderMcpCaller,
  deps: BuilderToolDeps
): Promise<ToolCallResult> {
  const startedAt = deps.now().getTime();
  let result: ToolCallResult;
  try {
    result = await callBuilderTool(name, args, caller, deps);
  } catch (err) {
    result = {
      ok: false,
      code: JSONRPC_INTERNAL_ERROR,
      message: err instanceof Error ? err.message : 'internal error',
    };
  }

  await deps.audit({
    actionType: 'builder_mcp.tool_call',
    actorUserId: caller.userId,
    payload: {
      tool: name,
      keyId: caller.keyId,
      argNames: Object.keys(args).sort(),
      outcome: !result.ok ? 'rpc_error' : result.result.isError ? 'tool_error' : 'ok',
      durationMs: deps.now().getTime() - startedAt,
    },
    auditReason: `Builder (${caller.email}) called ${name} via builder MCP`,
  });

  return result;
}
