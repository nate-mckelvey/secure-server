/**
 * packages/shared/src/devjock.ts
 *
 * DevJock chat client. Used by the chat surface (apps/web/app/chat/actions.ts)
 * and Phase 2 cron/worker patterns.
 *
 * Transport: MCP-over-HTTP JSON-RPC (Streamable HTTP) at
 * https://tasks-mcp.devjock.com/mcp/. DevJock returns SSE-framed responses;
 * we parse the single final `data: {...}` envelope.
 *
 * Auth: OAuth bearer token. Reads `DEVJOCK_BEARER_TOKEN` from env. If a
 * `DEVJOCK_REFRESH_TOKEN` + `DEVJOCK_CLIENT_ID` are set and the bearer 401s,
 * we refresh once and retry. Refresh-token rotation (DevJock may issue a new
 * one on each refresh) is logged with a warning so the operator can update env.
 *
 * Cost tracking: DevJock's chat_with_agent response does NOT include token
 * counts, but their billing ledger does — after every NEW-chat call we GET
 * /v1.0/billing/chat-token-usage?chat_id=N on api.devjock.com (same bearer)
 * and return the REAL token counts + 8-decimal cost from the ledger
 * (usage.estimation_method='devjock_billing'). The old 4-chars/token +
 * Haiku-pricing heuristic remains ONLY as the fail-open fallback
 * ('char_based'): resumed chats (the endpoint returns cumulative chat
 * totals, not per-call deltas), billing outages, and the
 * DEVJOCK_BILLING_LOOKUP_DISABLED=1 kill-switch.
 *
 * Feature flag: if DEVJOCK_BEARER_TOKEN is not set OR DEVJOCK_DISABLED=1,
 * `isDevjockEnabled()` returns false. Callers should branch to a stub.
 */

import { logger, redact } from './logger';
import type { LiveAgentConfig, LivePromptBody } from './config-drift/expected-config';
import { projectLiveAgentConfig, projectLivePromptBody } from './config-drift/project';

// ===== Constants =============================================================

/**
 * Env-driven DevJock agent id resolution (e.g. DEVJOCK_ORCHESTRATOR_AGENT_ID).
 *
 * Pattern: code references the agent via `resolveDevjockAgentIdFromEnv(envVar)`;
 * when the env var is set on the host, the agent fires. When unset, returns
 * null and the caller branches to a graceful-degradation path (stub reply).
 * Same shape as REDIS_URL / EMAIL_PROVIDER dormancy.
 *
 * Activation = 1 env-paste + `pm2 reload` on the host. No code redeploy.
 *
 * Returns null for missing env, empty string, non-numeric, or non-positive
 * values — surfaces as "agent dormant" to the caller instead of a runtime
 * crash inside `devjockChat`.
 */
export function resolveDevjockAgentIdFromEnv(envVarName: string): number | null {
  const raw = process.env[envVarName];
  if (!raw) return null;
  const id = Number.parseInt(raw, 10);
  if (!Number.isFinite(id) || id <= 0) return null;
  return id;
}

const DEFAULT_API_URL = 'https://tasks-mcp.devjock.com/mcp/';
const DEFAULT_TOKEN_ENDPOINT = 'https://tasks-mcp.devjock.com/oauth/token';
const DEFAULT_TIMEOUT_MS = 90_000;
const MCP_PROTOCOL_VERSION = '2025-06-18';

// Anthropic published pricing as of 2026-05 (per million tokens).
// Haiku 4.5 is the chassis' default cost-estimation assumption.
const HAIKU_INPUT_PER_MTOK_USD = 0.8;
const HAIKU_OUTPUT_PER_MTOK_USD = 4.0;

/**
 * The client's DevJock workspace id — STRICTLY env-driven
 * (DEVJOCK_PLATFORM_WORKSPACE_ID). 0 = unconfigured: devjockChat refuses to
 * fire and callers branch to their dormant/stub paths. There is deliberately
 * NO numeric default — a fallback id would silently point a fresh fork at
 * another client's (or the operator's) workspace.
 */
export const DEVJOCK_WORKSPACE_ID = (() => {
  const v = process.env.DEVJOCK_PLATFORM_WORKSPACE_ID;
  const n = v ? parseInt(v, 10) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
})();

// ===== Types =================================================================

export interface DevjockChatRequest {
  /** Either agent_slug or agent_id is required. agent_id wins if both set. */
  agent_slug?: string;
  agent_id?: number;
  workspace_id: number;
  message: string;
  /** Resume an existing DevJock chat session. If absent + new_chat=true, fresh chat. */
  chat_id?: string;
  /** Link this chat to a DevJock task for traceability. */
  task_id?: string;
  /** Force a brand-new DevJock chat session. */
  new_chat?: boolean;
  /**
   * Default true. Set false for prospect-facing surfaces so the agent
   * doesn't address the operator by name.
   *
   * HISTORY: DevJock briefly exposed a sibling context flag,
   * `insert_workforce_roster` (documented 2026-08-11), then REMOVED it from
   * the chat_with_agent tool schema without notice at ~2026-08-12 21:30 UTC —
   * pydantic rejected any call still sending it as an unexpected keyword.
   * This client never sent it; do not add it. Schema drift like this is
   * absorbed by the unexpected-keyword retry in devjockChat.
   */
  insert_user_context?: boolean;
  /** Override the agent's configured model for this single call. */
  ai_model_override?: string;
  /** Custom title for new chat sessions; ignored if resuming an existing chat_id. */
  chat_session_name?: string;
  /** Per-call timeout. Default 90s (Haiku + sub-agent loop needs headroom). */
  timeout_ms?: number;
}

export interface DevjockChatResponse {
  chat_id: string;
  text: string;
  model: string;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cost_usd: number;
    /**
     * 'devjock_billing' = real numbers from DevJock's billing ledger
     * (new-chat calls only — the endpoint returns cumulative chat totals).
     * 'char_based' = local 4-chars/token heuristic fallback.
     */
    estimation_method: 'char_based' | 'devjock_billing';
    /** Present only when estimation_method === 'devjock_billing'. */
    total_tokens?: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
    thinking_tokens?: number;
  };
  /** Raw structuredContent for advanced consumers. */
  raw?: unknown;
}

/** Parsed response of GET /v1.0/billing/chat-token-usage?chat_id=N. */
export interface DevjockChatTokenUsage {
  chat_id: number;
  message_count: number;
  totals: {
    input_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    thinking_tokens: number;
    output_tokens: number;
    total_tokens: number;
    duration_ms: number;
    /** Parsed from DevJock's 8-decimal string (e.g. "0.01163400"). */
    cost_usd: number;
  };
  latest_model: string | null;
  latest_provider: string | null;
}

export class DevjockError extends Error {
  constructor(
    public readonly code:
      | 'NO_AUTH'
      | 'BAD_REQUEST'
      | 'UNKNOWN_AGENT'
      | 'HTTP_ERROR'
      | 'JSONRPC_ERROR'
      | 'AGENT_ERROR'
      | 'PARSE_ERROR'
      | 'REFRESH_FAILED'
      | 'DISABLED',
    message: string
  ) {
    super(message);
    this.name = 'DevjockError';
  }
}

// ===== Slug → id resolution ==================================================

// [CLIENT] Optional static slug → agent-id map for agents this portal calls
// by slug. The chassis pattern prefers env-resolved ids
// (resolveDevjockAgentIdFromEnv) — leave this empty unless a stable,
// provisioned agent is easier to reference by slug.
const SLUG_TO_ID: Record<string, number> = {};

// ===== Feature flag ==========================================================

export function isDevjockEnabled(): boolean {
  // The portal-wide AI switch (./ai-provider): DevJock runs only when it is
  // the selected provider, whatever credentials are present.
  if (process.env.AI_PROVIDER?.trim().toLowerCase() !== 'devjock') return false;
  if (process.env.DEVJOCK_DISABLED === '1') return false;
  return Boolean(process.env.DEVJOCK_BEARER_TOKEN);
}

// ===== Token cache + refresh =================================================

interface CachedToken {
  accessToken: string;
  expiresAt: number; // ms epoch
}
let tokenCache: CachedToken | null = null;

function loadEnvBearerToken(): string | null {
  const t = process.env.DEVJOCK_BEARER_TOKEN;
  return t && t.length > 0 ? t : null;
}

async function getAccessToken(): Promise<string> {
  if (tokenCache && tokenCache.expiresAt > Date.now() + 60_000) {
    return tokenCache.accessToken;
  }
  const envToken = loadEnvBearerToken();
  if (envToken && !tokenCache) {
    // Seed cache with conservative 1h validity. We'll refresh on actual 401.
    tokenCache = { accessToken: envToken, expiresAt: Date.now() + 60 * 60 * 1000 };
    return envToken;
  }
  if (envToken && tokenCache && tokenCache.accessToken === envToken) {
    return envToken;
  }
  // Cache stale or env changed — force refresh
  return refreshAccessToken();
}

async function refreshAccessToken(): Promise<string> {
  const refreshToken = process.env.DEVJOCK_REFRESH_TOKEN;
  const clientId = process.env.DEVJOCK_CLIENT_ID;
  const tokenEndpoint = process.env.DEVJOCK_TOKEN_ENDPOINT ?? DEFAULT_TOKEN_ENDPOINT;

  if (!refreshToken || !clientId) {
    const env = loadEnvBearerToken();
    if (env) {
      return env;
    }
    throw new DevjockError(
      'NO_AUTH',
      'DEVJOCK_BEARER_TOKEN missing and no refresh credentials (DEVJOCK_REFRESH_TOKEN + DEVJOCK_CLIENT_ID) configured'
    );
  }

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  });

  const res = await fetch(tokenEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '<unreadable>');
    throw new DevjockError(
      'REFRESH_FAILED',
      `Token refresh ${res.status} from ${tokenEndpoint}: ${text.slice(0, 300)}`
    );
  }

  const json = (await res.json()) as {
    access_token: string;
    expires_in?: number;
    refresh_token?: string;
    token_type?: string;
  };

  if (typeof json.access_token !== 'string' || json.access_token.length === 0) {
    throw new DevjockError('REFRESH_FAILED', 'Token endpoint returned no access_token');
  }

  const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : 60 * 60;
  tokenCache = {
    accessToken: json.access_token,
    expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
  };

  if (json.refresh_token && json.refresh_token !== refreshToken) {
    logger.warn('devjock.refresh_token_rotated', {
      note: 'DevJock issued a new refresh_token. Update DEVJOCK_REFRESH_TOKEN env var to avoid future failures when the current one is invalidated.',
    });
  }

  return json.access_token;
}

// ===== MCP transport =========================================================

let nextRequestId = 1;

interface MCPCallResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

async function callMCPTool(
  toolName: string,
  toolArgs: Record<string, unknown>,
  opts: { timeoutMs?: number } = {}
): Promise<MCPCallResult> {
  const apiUrl = process.env.DEVJOCK_API_URL ?? DEFAULT_API_URL;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const requestId = nextRequestId++;
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: requestId,
    method: 'tools/call',
    params: { name: toolName, arguments: toolArgs },
  });

  let attempt = 0;
  while (true) {
    attempt++;
    const accessToken = await getAccessToken();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);

    let res: Response;
    try {
      res = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
        },
        body,
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (
      res.status === 401 &&
      attempt === 1 &&
      process.env.DEVJOCK_REFRESH_TOKEN &&
      process.env.DEVJOCK_CLIENT_ID
    ) {
      logger.warn('devjock.token_401_refresh', { tool: toolName });
      tokenCache = null;
      await refreshAccessToken();
      continue;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '<unreadable>');
      throw new DevjockError(
        'HTTP_ERROR',
        `MCP HTTP ${res.status} (tool=${toolName}): ${text.slice(0, 300)}`
      );
    }

    const text = await res.text();
    return parseSSEResponse(text, requestId);
  }
}

function parseSSEResponse(sseText: string, expectedId: number): MCPCallResult {
  const dataLines = sseText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('data: '));

  if (dataLines.length === 0) {
    // Some MCP servers fall back to plain JSON when Accept: application/json
    // wins out. Try parsing the whole body as JSON as a fallback.
    try {
      const env = JSON.parse(sseText) as {
        id?: number;
        result?: MCPCallResult;
        error?: { code: number; message: string };
      };
      if (env.error) {
        throw new DevjockError(
          'JSONRPC_ERROR',
          `JSON-RPC error ${env.error.code}: ${env.error.message}`
        );
      }
      if (env.result) return env.result;
    } catch {
      // fall through to error below
    }
    throw new DevjockError(
      'PARSE_ERROR',
      `No SSE data lines and not parseable as JSON. Body head: ${sseText.slice(0, 200)}`
    );
  }

  const lastRaw = dataLines[dataLines.length - 1];
  if (!lastRaw) {
    throw new DevjockError('PARSE_ERROR', 'SSE response had filtered-empty data lines');
  }
  const lastDataLine = lastRaw.slice('data: '.length);
  let envelope: { id?: number; result?: MCPCallResult; error?: { code: number; message: string } };
  try {
    envelope = JSON.parse(lastDataLine);
  } catch {
    throw new DevjockError(
      'PARSE_ERROR',
      `Bad JSON in SSE data line: ${lastDataLine.slice(0, 200)}`
    );
  }
  if (envelope.error) {
    throw new DevjockError(
      'JSONRPC_ERROR',
      `JSON-RPC error ${envelope.error.code}: ${envelope.error.message}`
    );
  }
  if (envelope.id !== expectedId) {
    logger.warn('devjock.id_mismatch', {
      expected_id: expectedId,
      received_id: envelope.id,
    });
  }
  if (!envelope.result) {
    throw new DevjockError('PARSE_ERROR', 'JSON-RPC envelope had no result');
  }
  return envelope.result;
}

// ===== Cost estimation (fallback only — see billing lookup below) ===========

function estimateUsage(
  inputText: string,
  outputText: string
): { input_tokens: number; output_tokens: number; cost_usd: number } {
  const input_tokens = Math.ceil(inputText.length / 4);
  const output_tokens = Math.ceil(outputText.length / 4);
  const cost_usd =
    (input_tokens * HAIKU_INPUT_PER_MTOK_USD + output_tokens * HAIKU_OUTPUT_PER_MTOK_USD) /
    1_000_000;
  return { input_tokens, output_tokens, cost_usd };
}

// ===== Billing ledger lookup =================================================
//
// DevJock's billing ledger (their designated source of truth for per-chat
// spend) exposes real token counts + cost at
//   GET https://api.devjock.com/v1.0/billing/chat-token-usage?chat_id=N
// on the SAME bearer the MCP calls use. Read-only, workspace-scoped, not
// credit-gated. The endpoint returns CUMULATIVE totals for the chat, so
// callers must only attribute them to a single call when that call created
// the chat (new_chat) — devjockChat enforces this.
//
// Fail-open by design: any failure returns null and the caller keeps the
// char-based estimate. A small failure-streak breaker (3 strikes → 120s
// cooldown) keeps a billing-API outage from adding per-call timeout latency
// to interactive chat surfaces.

const DEFAULT_BILLING_API_URL = 'https://api.devjock.com';
const BILLING_LOOKUP_TIMEOUT_MS = 6_000;
const BILLING_BREAKER_THRESHOLD = 3;
const BILLING_BREAKER_COOLDOWN_MS = 120_000;

let billingFailureStreak = 0;
let billingCooldownUntil = 0;

/** Test hook — resets the billing-lookup breaker state. */
export function __resetDevjockBillingForTests(): void {
  billingFailureStreak = 0;
  billingCooldownUntil = 0;
}

function isBillingLookupEnabled(): boolean {
  return process.env.DEVJOCK_BILLING_LOOKUP_DISABLED !== '1';
}

function toNonNegativeInt(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

/**
 * Fetch real token counts + cost for one DevJock chat from the billing
 * ledger. Never throws — returns null on any transport, auth, parse, or
 * breaker-cooldown condition. Exported for direct use (e.g. re-reconciling a
 * stored devjock_chat_id later).
 */
export async function devjockChatTokenUsage(
  chatId: string | number
): Promise<DevjockChatTokenUsage | null> {
  if (!isDevjockEnabled() || !isBillingLookupEnabled()) return null;
  const idNum = Number(chatId);
  if (!Number.isFinite(idNum) || idNum <= 0) return null;
  if (Date.now() < billingCooldownUntil) return null;

  const base = process.env.DEVJOCK_BILLING_API_URL ?? DEFAULT_BILLING_API_URL;
  const url = `${base.replace(/\/$/, '')}/v1.0/billing/chat-token-usage?chat_id=${idNum}`;

  try {
    let accessToken = await getAccessToken();
    let res = await fetchBillingOnce(url, accessToken);
    if (
      (res.status === 401 || res.status === 403) &&
      process.env.DEVJOCK_REFRESH_TOKEN &&
      process.env.DEVJOCK_CLIENT_ID
    ) {
      // Mirror the callMCPTool 401 path: drop the cache, refresh once, retry.
      tokenCache = null;
      accessToken = await refreshAccessToken();
      res = await fetchBillingOnce(url, accessToken);
    }
    if (!res.ok) {
      throw new DevjockError('HTTP_ERROR', `billing lookup HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
      chat_id?: unknown;
      message_count?: unknown;
      totals?: Record<string, unknown>;
      latest_model?: unknown;
      latest_provider?: unknown;
    };
    const totals = body.totals;
    if (!totals || typeof totals !== 'object') {
      throw new DevjockError('PARSE_ERROR', 'billing lookup response had no totals');
    }
    billingFailureStreak = 0;
    return {
      chat_id: toNonNegativeInt(body.chat_id ?? idNum),
      message_count: toNonNegativeInt(body.message_count),
      totals: {
        input_tokens: toNonNegativeInt(totals.input_tokens),
        cache_read_tokens: toNonNegativeInt(totals.cache_read_tokens),
        cache_write_tokens: toNonNegativeInt(totals.cache_write_tokens),
        thinking_tokens: toNonNegativeInt(totals.thinking_tokens),
        output_tokens: toNonNegativeInt(totals.output_tokens),
        total_tokens: toNonNegativeInt(totals.total_tokens),
        duration_ms: toNonNegativeInt(totals.duration_ms),
        cost_usd: (() => {
          const n = Number(totals.cost_usd);
          return Number.isFinite(n) && n >= 0 ? n : 0;
        })(),
      },
      latest_model: typeof body.latest_model === 'string' ? body.latest_model : null,
      latest_provider: typeof body.latest_provider === 'string' ? body.latest_provider : null,
    };
  } catch (err) {
    billingFailureStreak += 1;
    if (billingFailureStreak >= BILLING_BREAKER_THRESHOLD) {
      billingCooldownUntil = Date.now() + BILLING_BREAKER_COOLDOWN_MS;
      billingFailureStreak = 0;
    }
    logger.warn('devjock.billing_lookup_failed', {
      chat_id: idNum,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function fetchBillingOnce(url: string, accessToken: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BILLING_LOOKUP_TIMEOUT_MS);
  try {
    return await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

// ===== Schema-drift tolerance ================================================
//
// DevJock evolves the chat_with_agent schema without notice (observed live: the
// `insert_workforce_roster` flag was accepted on 2026-08-12 19:01 UTC and
// rejected as an unexpected keyword by 21:30 UTC the same day — pydantic then
// hard-failed every call still sending it; this chassis never sent that flag,
// but any of its own optional args could be removed the same way). When the
// server rejects one of the OPTIONAL args this client sends, we suppress it
// for the process lifetime and retry the call once — degraded (the arg's
// intent is lost, which the error-level log surfaces) beats a fleet-wide hard
// failure. Structural args (workspace_id, agent_id, message, chat_id,
// new_chat) are deliberately NOT droppable: losing them changes the call's
// meaning.

const DROPPABLE_CHAT_ARGS = new Set([
  'insert_user_context',
  'task_id',
  'chat_session_name',
  'ai_model',
]);

const suppressedChatArgs = new Set<string>();

/** Test hook — clears the process-wide suppressed-arg set. */
export function __resetDevjockArgSuppressionForTests(): void {
  suppressedChatArgs.clear();
}

/**
 * Extract the offending argument name from a pydantic
 * `unexpected_keyword_argument` tool error, but only if it is one of the
 * droppable args above. Error shape (observed live, 2026-08-12):
 *   "1 validation error for call[chat_with_agent]\n<arg>\n  Unexpected keyword argument ..."
 */
function rejectedArgFromError(errText: string): string | null {
  if (!errText.includes('unexpected_keyword_argument')) return null;
  const m = /validation error[^\n]*\n(\w+)\n\s*Unexpected keyword argument/.exec(errText);
  const arg = m?.[1];
  return arg && DROPPABLE_CHAT_ARGS.has(arg) ? arg : null;
}

async function callChatWithAi(
  args: Record<string, unknown>,
  agentId: number | undefined,
  timeoutMs: number | undefined
): Promise<MCPCallResult> {
  const startedAt = Date.now();
  try {
    return await callMCPTool('chat_with_agent', args, { timeoutMs });
  } catch (err) {
    logger.error('devjock.chat_failed', {
      agent_id: agentId,
      duration_ms: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

// ===== Public API ============================================================

export async function devjockChat(req: DevjockChatRequest): Promise<DevjockChatResponse> {
  if (!isDevjockEnabled()) {
    throw new DevjockError(
      'DISABLED',
      'DevJock disabled (DEVJOCK_BEARER_TOKEN missing or DEVJOCK_DISABLED=1). Caller should branch to fallback.'
    );
  }

  if (!req.agent_id && !req.agent_slug) {
    throw new DevjockError('BAD_REQUEST', 'devjockChat requires agent_id or agent_slug');
  }

  if (!req.workspace_id || req.workspace_id <= 0) {
    throw new DevjockError(
      'BAD_REQUEST',
      'devjockChat requires a positive workspace_id (set DEVJOCK_PLATFORM_WORKSPACE_ID — there is no default workspace)'
    );
  }

  let agentId = req.agent_id;
  if (!agentId && req.agent_slug) {
    agentId = SLUG_TO_ID[req.agent_slug];
    if (!agentId) {
      throw new DevjockError(
        'UNKNOWN_AGENT',
        `No agent_id mapping for slug "${req.agent_slug}". Update SLUG_TO_ID in packages/shared/src/devjock.ts after provisioning.`
      );
    }
  }

  const args: Record<string, unknown> = {
    workspace_id: req.workspace_id,
    agent_id: agentId,
    message: req.message,
  };
  if (req.chat_id) args.chat_id = req.chat_id;
  if (req.task_id) args.task_id = req.task_id;
  if (req.new_chat) args.new_chat = 1;
  if (req.insert_user_context === false) args.insert_user_context = 0;
  if (req.ai_model_override) args.ai_model = req.ai_model_override;
  if (req.chat_session_name) args.chat_session_name = req.chat_session_name;

  // Drop any arg DevJock's schema rejected earlier in this process (see
  // rejectedArgFromError). Keeps a provider-side parameter removal a
  // one-retry blip instead of a fleet-wide outage.
  for (const name of suppressedChatArgs) delete args[name];

  const startedAt = Date.now();
  let result = await callChatWithAi(args, agentId, req.timeout_ms);

  if (result.isError) {
    const errText = result.content?.[0]?.text ?? 'unknown DevJock error';

    // Self-healing retry: DevJock removed the `insert_workforce_roster`
    // parameter from the chat_with_agent schema without notice (~2026-08-12
    // 21:30 UTC) and pydantic rejected every call still sending it — a
    // multi-hour outage upstream for a droppable flag. If the server rejects
    // one of OUR optional args as an unexpected keyword, suppress it
    // process-wide, log loudly, and retry once without it.
    const rejectedArg = rejectedArgFromError(errText);
    if (rejectedArg && rejectedArg in args) {
      suppressedChatArgs.add(rejectedArg);
      logger.error('devjock.chat_arg_rejected', {
        agent_id: agentId,
        arg: rejectedArg,
        note: 'DevJock chat_with_agent schema no longer accepts this argument — suppressed for this process + retried. Align the client with the new schema.',
      });
      delete args[rejectedArg];
      result = await callChatWithAi(args, agentId, req.timeout_ms);
    }
  }

  if (result.isError) {
    const errText = result.content?.[0]?.text ?? 'unknown DevJock error';
    logger.error('devjock.tool_error', {
      agent_id: agentId,
      duration_ms: Date.now() - startedAt,
      error: errText,
    });
    throw new DevjockError('AGENT_ERROR', errText);
  }

  const sc = result.structuredContent as
    | {
        chat_id?: number | string;
        chat_name?: string;
        model?: string;
        message?: string;
      }
    | undefined;

  if (!sc || typeof sc.message !== 'string' || sc.message.length === 0) {
    throw new DevjockError('PARSE_ERROR', 'DevJock response had no structuredContent.message');
  }

  const chatId = String(sc.chat_id ?? '');

  // Prefer REAL numbers from DevJock's billing ledger over the char-based
  // heuristic. Only when this call CREATED the chat (new_chat): the endpoint
  // returns cumulative chat totals, so attributing them to a single call on
  // a resumed chat would overcount. Guard on total_tokens > 0 so a
  // not-yet-written ledger row (all zeros) can't record a free call.
  let usage: DevjockChatResponse['usage'] = {
    ...estimateUsage(req.message, sc.message),
    estimation_method: 'char_based',
  };
  if (req.new_chat && chatId) {
    const real = await devjockChatTokenUsage(chatId);
    if (real && real.totals.total_tokens > 0) {
      usage = {
        input_tokens: real.totals.input_tokens,
        output_tokens: real.totals.output_tokens,
        cost_usd: real.totals.cost_usd,
        estimation_method: 'devjock_billing',
        total_tokens: real.totals.total_tokens,
        cache_read_tokens: real.totals.cache_read_tokens,
        cache_write_tokens: real.totals.cache_write_tokens,
        thinking_tokens: real.totals.thinking_tokens,
      };
    }
  }

  logger.info('devjock.chat_ok', {
    agent_id: agentId,
    duration_ms: Date.now() - startedAt,
    chat_id: chatId,
    model: sc.model,
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    cost_usd: usage.cost_usd,
    usage_source: usage.estimation_method,
    response_preview: redact(sc.message.slice(0, 120)),
  });

  return {
    chat_id: chatId,
    text: sc.message,
    model: sc.model ?? '',
    usage,
    raw: sc,
  };
}

// ===== Management-tool reads (config-drift tripwire, R6) =====================
//
// Thin typed readers over the SAME MCP transport + bearer that `chat_with_agent`
// uses. `read_agent_blueprint` / `read_single_prompt` are exposed on the SAME
// tasks-mcp.devjock.com/mcp/ endpoint, so the scheduled config-drift check can
// compare the LIVE agent config against the pinned expectations in
// client.config.json (devjock.expectedAgents) without a separate management
// token. Ported from the upstream project.
//
// These are NOT portal /api/mcp agent-tools — they are internal reads of
// DevJock's OWN management API. They NEVER throw (return null / {body:null}
// on any transport, error, or parse failure) so the caller is always
// fail-safe.

const MANAGEMENT_READ_TIMEOUT_MS = 30_000;

/** Parse a management-tool result into its JSON payload (structuredContent or text). */
function parseManagementResult(result: MCPCallResult): unknown {
  if (result.isError) {
    throw new DevjockError('AGENT_ERROR', result.content?.[0]?.text ?? 'management tool error');
  }
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const text = result.content?.find((c) => typeof c.text === 'string')?.text;
  if (typeof text !== 'string' || text.length === 0) {
    throw new DevjockError('PARSE_ERROR', 'management tool returned no text content');
  }
  return JSON.parse(text);
}

/**
 * Read one DevJock agent's live config (`read_agent_blueprint`) and project it into a
 * `LiveAgentConfig`. Returns null on any failure (disabled, transport, parse)
 * — the differ maps null to an `agent_unreadable` finding.
 */
export async function devjockReadAgent(agentId: number): Promise<LiveAgentConfig | null> {
  if (!isDevjockEnabled()) return null;
  try {
    const result = await callMCPTool(
      'read_agent_blueprint',
      { agent_id: agentId },
      { timeoutMs: MANAGEMENT_READ_TIMEOUT_MS }
    );
    return projectLiveAgentConfig(parseManagementResult(result));
  } catch (err) {
    logger.warn('devjock.read_agent_failed', {
      agent_id: agentId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** One row of `list_agent_blueprints`, reduced to what a builder browses by. */
export interface DevjockAgentSummary {
  id: number;
  name: string;
  description: string | null;
  category: string | null;
  active: boolean;
}

/**
 * List the agents visible in a workspace (`list_agent_blueprints`). Returns
 * null on any failure (disabled, transport, parse) — never throws.
 */
export async function devjockListAgents(
  workspaceId: number
): Promise<DevjockAgentSummary[] | null> {
  if (!isDevjockEnabled()) return null;
  try {
    const result = await callMCPTool(
      'list_agent_blueprints',
      { workspace_id: workspaceId, page_size: 200 },
      { timeoutMs: MANAGEMENT_READ_TIMEOUT_MS }
    );
    const payload = parseManagementResult(result) as { items?: unknown };
    const items = Array.isArray(payload?.items) ? payload.items : [];
    return items.flatMap((raw): DevjockAgentSummary[] => {
      const r = raw as Record<string, unknown>;
      const id = Number(r.id);
      if (!Number.isInteger(id) || id <= 0) return [];
      return [
        {
          id,
          name: typeof r.name === 'string' ? r.name : `agent ${id}`,
          description: typeof r.description === 'string' ? r.description : null,
          category: typeof r.category === 'string' ? r.category : null,
          active: r.active !== false,
        },
      ];
    });
  } catch (err) {
    logger.warn('devjock.list_agents_failed', {
      workspace_id: workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Read one DevJock prompt body (`read_single_prompt`) and project it into a
 * `LivePromptBody`. Returns `{ promptId, body: null }` on any failure — the
 * differ maps a null body to a `prompt_unreadable` finding.
 */
export async function devjockReadPrompt(promptId: number): Promise<LivePromptBody> {
  if (!isDevjockEnabled()) return { promptId, body: null };
  try {
    const result = await callMCPTool(
      'read_single_prompt',
      { prompt_id: promptId },
      { timeoutMs: MANAGEMENT_READ_TIMEOUT_MS }
    );
    return projectLivePromptBody(promptId, parseManagementResult(result));
  } catch (err) {
    logger.warn('devjock.read_prompt_failed', {
      prompt_id: promptId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { promptId, body: null };
  }
}
