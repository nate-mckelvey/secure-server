/**
 * apps/web/lib/agent-tools/web-fetch.ts
 *
 * S258 Path PE-5 — re-export shim. The DB-bound web-fetch guard wrapper
 * (rate limits + agent_web_fetches audit rows + kill switch) RELOCATED to
 * packages/db/src/web-fetch-guards.ts so the apps/worker docs-generation
 * orchestrator uses the SAME governed fetch path. The /api/mcp route (and
 * any other apps/web caller) keeps importing from this path unchanged; new
 * code should import from '@client/db' directly.
 */

import 'server-only';

export {
  WEB_FETCH_PER_SESSION_LIMIT,
  WEB_FETCH_PER_WORKSPACE_LIMIT_PER_HOUR,
  isWebFetchEnabled,
  runWebFetchWithGuards,
  type WebFetchRequest,
  type WebFetchResponseBody,
} from '@client/db';

// Pure-core constants + types historically re-exported from this module —
// now sourced from @client/shared (web-fetch-core relocation, same slice).
export {
  WEB_FETCH_RESPONSE_CAP_CHARS,
  WEB_FETCH_TOTAL_DEADLINE_MS,
  WEB_FETCH_MAX_REDIRECTS,
  WEB_FETCH_MAX_URL_LENGTH,
  type WebFetchOutcome,
} from '@client/shared';
