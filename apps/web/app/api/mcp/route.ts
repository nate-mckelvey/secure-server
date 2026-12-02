/**
 * apps/web/app/api/mcp/route.ts
 *
 * MCP-protocol server endpoint that the AI orchestrator harness (DevJock) calls
 * when the portal's orchestrator agent invokes a tool.
 *
 * The tool surface is a REGISTRY, not a hardcoded list:
 *   - `lib/mcp/manifest.ts` — the single source of truth for `tools/list`
 *     (name + description + inputSchema). Adding a new integration API = add a
 *     spec here + a handler + a `dispatch.ts` case.
 *   - `lib/mcp/dispatch.ts` — name → handler.
 *   - `lib/mcp/handlers/*` — the per-tool implementations.
 *
 * This route is thin: bearer auth → rate limit → the shared JSON-RPC
 * transport (lib/mcp/jsonrpc.ts) → registry dispatch. See `docs/devjock-orchestrator.md` for how DevJock registers this
 * server + its tools.
 *
 * Auth: `Authorization: Bearer <CLIENT_MCP_BEARER_TOKEN>` (DevJock supplies it
 * via a workspace-scoped credential associated with the MCP server record).
 *
 * Dormant while AI is off (AI_PROVIDER=none, packages/shared/src/ai-provider.ts):
 * every request gets 503 `ai_disabled` before the bearer is even looked at,
 * so no tool runs without the portal-wide AI switch on.
 *
 * Identity: the bearer only proves the caller is DevJock. Identity-scoped
 * tools act for a user only through the per-turn chat capability the chat
 * loop mints (lib/mcp/turn-capability.ts) — never a session id the model
 * supplies.
 *
 * HTTP semantics: 401 bad bearer · 413 oversize body (refused while
 * streaming, never fully buffered) · 429 over the bearer's budget
 * (lib/rate-limit/mcp-rate-limit.ts) · 503 AI off or bearer unconfigured ·
 * 200 for every JSON-RPC response (including JSON-RPC errors).
 */

import { NextResponse, type NextRequest } from 'next/server';

import { isAiEnabled } from '@client/shared';

import { MCP_TOOL_SPECS } from '@/lib/mcp/manifest';
import { TOOL_DISPATCH } from '@/lib/mcp/dispatch';
import { dispatchMcpMethod, serveMcpRequest, type McpServer } from '@/lib/mcp/jsonrpc';
import { checkDevjockMcpRateLimit } from '@/lib/rate-limit/mcp-rate-limit';
import { JSONRPC_METHOD_NOT_FOUND, type ToolContext, isPositiveInt } from '@/lib/mcp/types';
// Relative import (not @/) — see footgun #132.
import { verifyBearer } from '../../../lib/agent-tools/bearer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_REQUEST_BODY_BYTES = 16 * 1024;

// Connection-level defaults (the orchestrator's DevJock workspace + agent).
const DEFAULT_WORKSPACE_ID = 55;
const DEFAULT_AGENT_TEMPLATE_ID = 399;

const DEVJOCK_MCP_SERVER: McpServer = {
  serverInfo: { name: 'client-portal', version: '1.0.0' },
  tools: MCP_TOOL_SPECS,
  async callTool(name, args) {
    const handler = TOOL_DISPATCH[name];
    if (!handler) {
      return { ok: false, code: JSONRPC_METHOD_NOT_FOUND, message: `unknown tool: ${name}` };
    }
    // Connection-level context, overridable per-call by the agent.
    const ctx: ToolContext = {
      workspaceId: DEFAULT_WORKSPACE_ID,
      agentTemplateId: isPositiveInt(args.agent_template_id)
        ? args.agent_template_id
        : DEFAULT_AGENT_TEMPLATE_ID,
      chatSessionId: null, // handlers coerce their own chat_session_id arg
      callerIp: null,
    };
    return handler(args, ctx);
  },
};

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!isAiEnabled()) {
    return NextResponse.json(
      { error: 'ai_disabled', detail: 'AI is switched off for this portal (AI_PROVIDER).' },
      { status: 503 }
    );
  }

  const auth = verifyBearer(req.headers.get('authorization'));
  if (!auth.ok) {
    if (auth.reason === 'no_secret_configured') {
      return NextResponse.json(
        { error: 'service_unavailable', detail: auth.detail },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { error: 'unauthorized', reason: auth.reason, detail: auth.detail },
      { status: 401 }
    );
  }

  const rate = await checkDevjockMcpRateLimit();
  if (!rate.ok) {
    return NextResponse.json(
      { error: 'rate_limited' },
      { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } }
    );
  }

  return serveMcpRequest(req, {
    maxBodyBytes: MAX_REQUEST_BODY_BYTES,
    component: 'mcp',
    dispatch: (envelope) => dispatchMcpMethod(envelope, DEVJOCK_MCP_SERVER),
  });
}
