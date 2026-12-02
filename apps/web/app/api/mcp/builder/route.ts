/**
 * apps/web/app/api/mcp/builder/route.ts
 *
 * The builder MCP endpoint — how the named builders (founders + users with
 * role 'builder') work on the server from Claude Code / Claude Desktop once
 * it sits behind your VPN. Distinct from /api/mcp, which is DevJock's
 * callback into the portal on one shared bearer.
 *
 * Auth: `Authorization: Bearer psb_…` — a PERSONAL key issued at
 * /admin/builder-keys. The key resolves to one person, who must still be an
 * active founder/builder (lib/builder-mcp/authenticate.ts). Every tool call
 * is audited under that person (lib/builder-mcp/rpc.ts). Body reading,
 * envelope handling and response framing are the shared MCP transport
 * (lib/mcp/jsonrpc.ts).
 *
 * HTTP semantics: 401 any auth failure (one shape — no oracle for which
 * check failed) · 413 oversize body (refused while streaming, never fully
 * buffered) · 429 over the per-key budget (lib/rate-limit/mcp-rate-limit.ts)
 * · 200 for every JSON-RPC response.
 */

import { NextResponse, type NextRequest } from 'next/server';

import { sendSecurityAlert } from '@/lib/security-alerts';
import { authenticateBuilderMcp } from '@/lib/builder-mcp/authenticate';
import { touchBuilderKey } from '@/lib/builder-mcp/keys';
import { serveMcpRequest } from '@/lib/mcp/jsonrpc';
import { checkBuilderMcpRateLimit } from '@/lib/rate-limit/mcp-rate-limit';
import { PROD_AUTH_DEPS, PROD_TOOL_DEPS } from '@/lib/builder-mcp/prod-deps';
import { dispatchBuilderRpc } from '@/lib/builder-mcp/rpc';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_REQUEST_BODY_BYTES = 64 * 1024;

/** Auth failures worth a security_events row: a real key used when it should not work. */
const NOTABLE_DENIALS = new Set(['revoked', 'expired', 'owner_inactive', 'role_not_allowed']);

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await authenticateBuilderMcp(req.headers.get('authorization'), PROD_AUTH_DEPS);
  if (!auth.ok) {
    if (NOTABLE_DENIALS.has(auth.reason)) {
      await sendSecurityAlert({
        eventType: 'builder_mcp.auth_denied',
        severity: 'medium',
        actorUserId: auth.userId,
        payload: { reason: auth.reason, keyId: auth.keyId ?? null },
      });
    }
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  const caller = auth.caller;

  const rate = await checkBuilderMcpRateLimit({ keyId: caller.keyId });
  if (!rate.ok) {
    return NextResponse.json(
      { error: 'rate_limited' },
      { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } }
    );
  }

  return serveMcpRequest(req, {
    maxBodyBytes: MAX_REQUEST_BODY_BYTES,
    component: 'builder-mcp',
    beforeDispatch: () => touchBuilderKey(caller.keyId, new Date()),
    dispatch: (envelope) => dispatchBuilderRpc(envelope, caller, PROD_TOOL_DEPS),
  });
}
