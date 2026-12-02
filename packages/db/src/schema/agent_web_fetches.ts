/**
 * packages/db/src/schema/agent_web_fetches.ts
 *
 * Audit + rate-limit ledger for the agent-callable web-fetch tool (S42 /
 * Path AB). Every call to the `web_fetch` MCP tool (served at `/api/mcp`)
 * writes one row here BEFORE the outbound HTTP fires, then UPDATEs the row
 * with the outcome after. Rows are append-only thereafter.
 *
 * Why a dedicated table (not agent_invocations or audit_log):
 *   - agent_invocations attributes Anthropic token cost. Web-fetch has no
 *     token cost; it has bytes-fetched + URL-final + HTTP status as the
 *     interesting columns.
 *   - audit_log is for high-risk admin/PII operations. A prospect-chat
 *     URL fetch is NEITHER admin nor PII; it's a routine agent action.
 *   - We need the dedicated columns to enforce the rate-limit policy:
 *       - per-chat-session: 10 successful fetches per session
 *       - per-workspace per-hour: 50 successful fetches
 *     Both windows are a `SELECT COUNT(*)` over (chat_session_id, status)
 *     or (workspace_id, status, created_at >= NOW() - INTERVAL 1 HOUR).
 *     A dedicated table lets the count queries hit narrow indexes.
 *
 * Tenant model:
 *   `agent_web_fetches` is `[PW]` platform-wide — same as
 *   stripe_webhook_events, refunds, disputes. The table is itself the
 *   audit ledger; read/write access doesn't need adminScopedQuery
 *   wrapping (the rule exempts platform tables — that exemption is what
 *   keeps the read path from needing one extra audit_log INSERT per
 *   rate-limit count). chat_session_id is retained as a USEFUL ANALYTICS
 *   COLUMN (so a future "show me everything this prospect's chat
 *   triggered" tool can JOIN to chat_sessions for tenant attribution).
 *
 * Status taxonomy (`status` column):
 *   - 'pending'           — row inserted, fetch in flight (cleaned to one
 *                           of the terminal states by the route handler;
 *                           a 'pending' row older than 60s indicates a
 *                           crashed handler — observable via the index)
 *   - 'success'           — fetch returned 2xx, body captured + stored
 *   - 'http_error'        — fetch returned non-2xx (recorded with status)
 *   - 'ssrf_blocked'      — URL rejected pre-fetch by SSRF guard
 *   - 'redirect_limit'    — exceeded max redirect chain (3 hops)
 *   - 'size_limit'        — response body exceeded the cap before close
 *   - 'timeout'           — fetch exceeded total deadline
 *   - 'rate_limited'      — caller exceeded per-session or per-workspace cap
 *   - 'disabled'          — ENABLE_AGENT_WEB_FETCH=0 (kill-switch path)
 *   - 'fetch_error'       — any other network error (DNS, TLS, connect refused)
 *
 * Privacy:
 *   - `url_requested` and `url_final` are stored verbatim. We DO NOT log
 *     the response body — only `response_chars` (the byte/char count of
 *     the extracted text). Avoids accumulating third-party page content
 *     in our DB.
 *   - `caller_ip` is the portal server's view of the caller (DevJock's
 *     egress IP). Useful for incident response (e.g. "did all the bursty
 *     fetches come from the same DevJock instance?"); not user PII.
 */

import {
  mysqlTable,
  bigint,
  varchar,
  int,
  text,
  datetime,
  index,
  mysqlEnum,
} from 'drizzle-orm/mysql-core';

import { chatSessions } from './chat_sessions';

export const agentWebFetchStatus = [
  'pending',
  'success',
  'http_error',
  'ssrf_blocked',
  'redirect_limit',
  'size_limit',
  'timeout',
  'rate_limited',
  'disabled',
  'fetch_error',
] as const;
export type AgentWebFetchStatus = (typeof agentWebFetchStatus)[number];

/**
 * @TenantScoped platform
 */
export const agentWebFetches = mysqlTable(
  'agent_web_fetches',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    // DevJock workspace id — always 49 in current configuration but stored
    // explicitly so future workspaces work without code changes. Indexed for
    // the per-workspace per-hour rate-limit query.
    workspaceId: int('workspace_id').notNull(),

    // DevJock agent template id .
    // Captured from the request payload; useful for "which agent is the
    // chattiest fetcher" queries.
    agentTemplateId: int('agent_template_id').notNull(),

    // FK to chat_sessions. NULL for smoke / probe / non-chat invocations.
    // Indexed for the per-session rate-limit query.
    chatSessionId: bigint('chat_session_id', { mode: 'number', unsigned: true }).references(
      () => chatSessions.id,
      { onDelete: 'set null' }
    ),

    // The URL the agent asked us to fetch (max 2048 chars per RFC 7230 best
    // practice; URLs longer than that are rejected at the route layer).
    urlRequested: varchar('url_requested', { length: 2048 }).notNull(),

    // The URL we actually landed on after redirects. NULL for SSRF-blocked
    // / disabled / rate-limited rows that never made the outbound call.
    urlFinal: varchar('url_final', { length: 2048 }),

    // Final HTTP status code (e.g. 200, 404, 503). NULL for non-fetch
    // outcomes (ssrf_blocked, rate_limited, disabled, etc.).
    httpStatus: int('http_status'),

    // Number of redirects followed (0..3). NULL when fetch never started.
    redirectCount: int('redirect_count'),

    // Number of characters in the extracted text body that we returned to
    // the agent. NULL when we never returned a body (errors / blocks).
    responseChars: int('response_chars'),

    // Total wall-clock duration in milliseconds. NULL until terminal state.
    durationMs: int('duration_ms'),

    status: mysqlEnum('status', agentWebFetchStatus).notNull().default('pending'),

    // Free-form short error description for non-success rows (e.g. "private
    // ip 10.0.0.5 blocked", "exceeded 200000 chars at offset 204800"). Null
    // for success.
    errorDetail: text('error_detail'),

    // Server-side view of the caller's IP. IPv6-safe (45 chars).
    callerIp: varchar('caller_ip', { length: 45 }),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
    completedAt: datetime('completed_at', { mode: 'date', fsp: 3 }),
  },
  (t) => ({
    // Per-session rate-limit query: SELECT COUNT(*) WHERE chat_session_id=?
    // AND status IN ('success', 'http_error') AND created_at >= ?
    chatSessionStatusCreatedIdx: index('agent_web_fetches_session_status_created_idx').on(
      t.chatSessionId,
      t.status,
      t.createdAt
    ),
    // Per-workspace per-hour rate-limit query: SELECT COUNT(*) WHERE
    // workspace_id=? AND status IN ('success', 'http_error')
    // AND created_at >= NOW() - INTERVAL 1 HOUR
    workspaceStatusCreatedIdx: index('agent_web_fetches_workspace_status_created_idx').on(
      t.workspaceId,
      t.status,
      t.createdAt
    ),
    // Time-window queries (e.g. "all fetches in last 24h").
    createdAtIdx: index('agent_web_fetches_created_at_idx').on(t.createdAt),
  })
);

export type AgentWebFetch = typeof agentWebFetches.$inferSelect;
export type NewAgentWebFetch = typeof agentWebFetches.$inferInsert;
