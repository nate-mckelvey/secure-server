/**
 * packages/db/src/web-fetch-guards.ts
 *
 * S42 / Path AB — DB-bound rate-limit + audit-row wrapper around the pure
 * web-fetch core. RELOCATED verbatim from apps/web/lib/agent-tools/
 * web-fetch.ts at S258 (Path PE-5) so the apps/worker docs-generation
 * orchestrator fetches a migrated client's live site through the SAME
 * governed path (SSRF guards, kill switch, workspace rate limit,
 * agent_web_fetches audit row) — the S257 promote-relocation precedent.
 * The old apps/web path re-exports from here for the /api/mcp route.
 *
 * Relocation delta: the single Sentry capture on the fail-closed
 * insert-pending path became a logger.error (packages/db carries no Sentry
 * dep, matching promote-legacy-client.ts); the error still propagates so
 * the caller's own reporter fires.
 *
 * Lifecycle of a single request:
 *   1. Caller (route / worker effect) invokes `runWebFetchWithGuards(...)`.
 *   2. We INSERT a row into `agent_web_fetches` with status='pending'
 *      (so a crashed handler leaves observable evidence).
 *   3. We check rate limits — per-session AND per-workspace — by
 *      counting prior 'success' / 'http_error' rows in the relevant
 *      windows. If exceeded → UPDATE row to status='rate_limited' + return.
 *   4. We check the kill switch (ENABLE_AGENT_WEB_FETCH). If '0' →
 *      UPDATE row to status='disabled' + return.
 *   5. We call `performWebFetchCore(...)` — the actual fetch.
 *   6. We UPDATE the row with the terminal state + fetch outcome.
 *   7. Return the outcome (with `text` cleared on non-success).
 *
 * Rate limit windows (S42 lock):
 *   - per-session: 10 successful fetches per chat_session_id (lifetime
 *     of the chat session — counts ALL non-error rows for that session).
 *   - per-workspace per-hour: 50 successful fetches in the trailing 60
 *     minutes for the same workspace_id.
 *   "Successful" here = status IN ('success', 'http_error', 'size_limit').
 *   SSRF-blocked / disabled / timeout / fetch_error / rate_limited do NOT
 *   count toward the limit (they consumed no remote resources OR were
 *   rejected pre-fetch by our own gate).
 */

import { performWebFetchCore, logger, type WebFetchOutcome } from '@client/shared';
import { sql, eq, and } from 'drizzle-orm';

import { db } from './index';
import { agentWebFetches } from './schema/agent_web_fetches';

// ---------------------------------------------------------------------------
// Rate-limit constants (S42 lock)

export const WEB_FETCH_PER_SESSION_LIMIT = 10;
export const WEB_FETCH_PER_WORKSPACE_LIMIT_PER_HOUR = 50;

// ---------------------------------------------------------------------------
// Types

export type WebFetchRequest = {
  workspaceId: number;
  agentTemplateId: number;
  chatSessionId: number | null;
  url: string;
  callerIp: string | null;
};

export type WebFetchResponseBody = {
  status: WebFetchOutcome['status'];
  url_final: string | null;
  http_status: number | null;
  redirect_count: number;
  response_chars: number | null;
  // Body included on 'success' AND 'size_limit' (size_limit returns the
  // capped + marker-suffixed text). Null on every other status.
  text: string | null;
  title: string | null;
  error_detail: string | null;
  duration_ms: number;
  fetch_id: number;
};

// ---------------------------------------------------------------------------
// Kill switch

export function isWebFetchEnabled(): boolean {
  // '0', 'false', 'no', '' all → disabled. Default (env var unset) → ENABLED
  // so local dev / preview deploys work out of the box. Prod will set '0'
  // explicitly during the soft-launch window.
  const raw = process.env.ENABLE_AGENT_WEB_FETCH;
  if (raw === undefined) return true;
  const lc = raw.trim().toLowerCase();
  return lc !== '0' && lc !== 'false' && lc !== 'no' && lc !== '';
}

// ---------------------------------------------------------------------------
// Rate-limit count queries

async function countPerSession(chatSessionId: number): Promise<number> {
  // Lifetime count for the chat session. We count INCLUDING http_error and
  // size_limit because each of those consumed remote resources.
  const rows = await db
    .select({ c: sql<number>`COUNT(*)` })
    .from(agentWebFetches)
    .where(
      and(
        eq(agentWebFetches.chatSessionId, chatSessionId),
        sql`${agentWebFetches.status} IN ('success','http_error','size_limit')`
      )
    );
  return Number(rows[0]?.c ?? 0);
}

async function countPerWorkspaceLastHour(workspaceId: number, now: Date): Promise<number> {
  const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  const rows = await db
    .select({ c: sql<number>`COUNT(*)` })
    .from(agentWebFetches)
    .where(
      and(
        eq(agentWebFetches.workspaceId, workspaceId),
        sql`${agentWebFetches.status} IN ('success','http_error','size_limit')`,
        sql`${agentWebFetches.createdAt} >= ${oneHourAgo}`
      )
    );
  return Number(rows[0]?.c ?? 0);
}

// ---------------------------------------------------------------------------
// DB writers

async function insertPendingRow(req: WebFetchRequest, now: Date): Promise<number> {
  // mysql2 rejects `undefined` as a bind parameter (throws "Bind parameters
  // must not contain undefined"). Drizzle passes `?? null` through verbatim
  // as SQL NULL, but `?? undefined` ends up at the driver as a positional
  // `undefined`. Use `?? null` for nullable columns. Latent footgun that
  // only surfaces once a real consumer calls; agent_web_fetches had 0 rows
  // through S42-S43 because the DevJock consumer was blocked.
  const inserted = await db.insert(agentWebFetches).values({
    workspaceId: req.workspaceId,
    agentTemplateId: req.agentTemplateId,
    chatSessionId: req.chatSessionId ?? null,
    urlRequested: req.url.length > 2048 ? req.url.slice(0, 2048) : req.url,
    callerIp: req.callerIp ?? null,
    status: 'pending',
    createdAt: now,
  });
  // drizzle-mysql2 returns the underlying mysql2 `[ResultSetHeader, FieldPacket[]]`
  // tuple — the same shape `checkout.ts#insertServiceOrder` reads. Reading
  // `.insertId` directly off the result returns undefined (the result IS an
  // array, not the ResultSetHeader). Latent footgun since S42; only surfaced
  // once a real consumer (agent 231) called the tool post-mysql2-null fix.
  const insertResult = inserted as unknown as [{ insertId?: number }, unknown];
  const insertId = insertResult[0]?.insertId;
  if (typeof insertId !== 'number' || insertId <= 0) {
    throw new Error('agent_web_fetches insert returned no insertId');
  }
  return insertId;
}

async function finalizeRow(opts: {
  fetchId: number;
  outcome: WebFetchOutcome;
  completedAt: Date;
}): Promise<void> {
  const { fetchId, outcome, completedAt } = opts;
  // `?? null` (not `?? undefined`) — mysql2 rejects undefined bind parameters.
  await db
    .update(agentWebFetches)
    .set({
      status: outcome.status,
      urlFinal: outcome.urlFinal ?? null,
      httpStatus: outcome.httpStatus ?? null,
      redirectCount: outcome.redirectCount,
      responseChars: outcome.responseChars ?? null,
      durationMs: outcome.durationMs,
      errorDetail: outcome.errorDetail ?? null,
      completedAt,
    })
    .where(eq(agentWebFetches.id, fetchId));
}

async function finalizeWithoutFetch(opts: {
  fetchId: number;
  status: 'rate_limited' | 'disabled';
  errorDetail: string;
  completedAt: Date;
}): Promise<void> {
  await db
    .update(agentWebFetches)
    .set({
      status: opts.status,
      errorDetail: opts.errorDetail,
      durationMs: 0,
      redirectCount: 0,
      completedAt: opts.completedAt,
    })
    .where(eq(agentWebFetches.id, opts.fetchId));
}

// ---------------------------------------------------------------------------
// Orchestrator

/**
 * Top-level entry from the route / worker effect. Always resolves with a
 * WebFetchResponseBody (never throws — except the fail-closed insert-pending
 * path below). Audit + DB writes happen even on the failure paths.
 *
 * Note: we accept the small DB-round-trip cost on every call (4 queries on
 * the happy path: insert + 2 count-checks + final update) because the rate
 * limits are themselves a function of DB state, not in-memory state. A
 * Redis-backed limiter would be faster but adds infra; for the per-session
 * + per-workspace cap sizes here (10 + 50/hr), MySQL is more than fine.
 */
export async function runWebFetchWithGuards(req: WebFetchRequest): Promise<WebFetchResponseBody> {
  const now = new Date();
  let fetchId: number;
  try {
    fetchId = await insertPendingRow(req, now);
  } catch (err) {
    // If the audit row insert fails, we have no observable record of this
    // fetch attempt. Fail closed: surface the error to the caller (route →
    // 500; worker effect → its own failure path + Sentry).
    logger.error('web_fetch.insert_pending_failed', {
      workspace_id: req.workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  // Kill switch first — cheaper than the rate-limit queries.
  if (!isWebFetchEnabled()) {
    await finalizeWithoutFetch({
      fetchId,
      status: 'disabled',
      errorDetail: 'web-fetch disabled via ENABLE_AGENT_WEB_FETCH env var',
      completedAt: new Date(),
    });
    return {
      status: 'disabled',
      url_final: null,
      http_status: null,
      redirect_count: 0,
      response_chars: null,
      text: null,
      title: null,
      error_detail: 'agent web-fetch tool is currently disabled',
      duration_ms: 0,
      fetch_id: fetchId,
    };
  }

  // Per-session rate limit (only when chat_session_id is supplied).
  if (req.chatSessionId !== null) {
    const sessionCount = await countPerSession(req.chatSessionId);
    if (sessionCount >= WEB_FETCH_PER_SESSION_LIMIT) {
      const detail = `chat session ${req.chatSessionId} exceeded ${WEB_FETCH_PER_SESSION_LIMIT} successful web-fetches`;
      await finalizeWithoutFetch({
        fetchId,
        status: 'rate_limited',
        errorDetail: detail,
        completedAt: new Date(),
      });
      return {
        status: 'rate_limited',
        url_final: null,
        http_status: null,
        redirect_count: 0,
        response_chars: null,
        text: null,
        title: null,
        error_detail: detail,
        duration_ms: 0,
        fetch_id: fetchId,
      };
    }
  }

  // Per-workspace per-hour rate limit.
  const workspaceCount = await countPerWorkspaceLastHour(req.workspaceId, now);
  if (workspaceCount >= WEB_FETCH_PER_WORKSPACE_LIMIT_PER_HOUR) {
    const detail = `workspace ${req.workspaceId} exceeded ${WEB_FETCH_PER_WORKSPACE_LIMIT_PER_HOUR} web-fetches in the last hour`;
    await finalizeWithoutFetch({
      fetchId,
      status: 'rate_limited',
      errorDetail: detail,
      completedAt: new Date(),
    });
    return {
      status: 'rate_limited',
      url_final: null,
      http_status: null,
      redirect_count: 0,
      response_chars: null,
      text: null,
      title: null,
      error_detail: detail,
      duration_ms: 0,
      fetch_id: fetchId,
    };
  }

  // All gates passed — run the fetch.
  const outcome = await performWebFetchCore({ url: req.url });

  await finalizeRow({ fetchId, outcome, completedAt: new Date() });

  // Return text only on success / size_limit. Other states had no body
  // worth returning.
  const includeText = outcome.status === 'success' || outcome.status === 'size_limit';
  return {
    status: outcome.status,
    url_final: outcome.urlFinal,
    http_status: outcome.httpStatus,
    redirect_count: outcome.redirectCount,
    response_chars: outcome.responseChars,
    text: includeText ? outcome.text : null,
    title: outcome.title,
    error_detail: outcome.errorDetail,
    duration_ms: outcome.durationMs,
    fetch_id: fetchId,
  };
}
