/**
 * apps/web/lib/mcp/handlers/web.ts
 *
 * Handler for the web_fetch tool. A thin wrapper over the guarded agent-tool
 * lib; all SSRF / rate-limit / audit behavior lives there.
 */

import 'server-only';

import { runWebFetchWithGuards, WEB_FETCH_MAX_URL_LENGTH } from '@/lib/agent-tools/web-fetch';

import {
  coerceChatSessionId,
  invalidParams,
  jsonToolResult,
  requireString,
  type ToolCallResult,
  type ToolContext,
} from '../types';

export async function handleWebFetch(
  args: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolCallResult> {
  const url = requireString(args.url);
  if (!url) return invalidParams('web_fetch.arguments.url is required (non-empty string)');
  if (url.length > WEB_FETCH_MAX_URL_LENGTH) {
    return invalidParams(`web_fetch.arguments.url exceeds ${WEB_FETCH_MAX_URL_LENGTH} chars`);
  }
  const chatSessionId = coerceChatSessionId(args.chat_session_id);
  if (chatSessionId === 'invalid') {
    return invalidParams('web_fetch.arguments.chat_session_id must be a positive integer or null');
  }

  const outcome = await runWebFetchWithGuards({
    workspaceId: ctx.workspaceId,
    agentTemplateId: ctx.agentTemplateId,
    chatSessionId,
    url,
    callerIp: ctx.callerIp,
  });

  const payload = {
    status: outcome.status,
    url_final: outcome.url_final,
    http_status: outcome.http_status,
    redirect_count: outcome.redirect_count,
    response_chars: outcome.response_chars,
    title: outcome.title,
    text: outcome.text,
    error_detail: outcome.error_detail,
    duration_ms: outcome.duration_ms,
    fetch_id: outcome.fetch_id,
  };
  const succeeded = outcome.status === 'success' || outcome.status === 'size_limit';
  return jsonToolResult(payload, !succeeded);
}
