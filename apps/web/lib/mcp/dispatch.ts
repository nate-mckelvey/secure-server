/**
 * apps/web/lib/mcp/dispatch.ts
 *
 * Name → handler dispatch for /api/mcp tools/call. Keep in lockstep with
 * `manifest.ts` (the schema source of truth): every spec name must have a
 * handler here, and vice versa (enforced by a test).
 */

import 'server-only';

import { handleWebFetch } from './handlers/web';
import { handleGetMyRequests, handleGetMyUsage, handleProposeRevision } from './handlers/portal';
import { type ToolCallResult, type ToolContext } from './types';

type DispatchFn = (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolCallResult>;

export const TOOL_DISPATCH: Record<string, DispatchFn> = {
  web_fetch: handleWebFetch,
  // Identity-scoped portal tools (identity = the turn's chat_capability arg).
  get_my_usage: handleGetMyUsage,
  get_my_requests: handleGetMyRequests,
  propose_revision: handleProposeRevision,
};

export function isKnownTool(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(TOOL_DISPATCH, name);
}
