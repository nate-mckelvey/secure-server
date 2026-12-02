/**
 * apps/web/lib/agent-tools/web-fetch-core.ts
 *
 * S258 Path PE-5 — re-export shim. The pure web-fetch core (SSRF guards +
 * HTML→text extractor + fetch orchestration) RELOCATED to
 * packages/shared/src/web-fetch-core.ts so the apps/worker docs pipeline
 * fetches a migrated client's live site through the SAME governed path.
 * Every existing apps/web import path keeps working through this shim; new
 * code should import from '@client/shared' directly.
 */

export {
  WEB_FETCH_MAX_URL_LENGTH,
  WEB_FETCH_MAX_REDIRECTS,
  WEB_FETCH_RESPONSE_CAP_CHARS,
  WEB_FETCH_TOTAL_DEADLINE_MS,
  WEB_FETCH_USER_AGENT,
  defaultWebFetchCoreDeps,
  classifyIpv4,
  classifyIpv6,
  firstNonPublicAddress,
  ssrfGuardedLookup,
  checkUrlSsrf,
  extractHtmlTitle as extractTitle,
  htmlToPlainText,
  applyResponseCap,
  readBodyWithCap,
  performWebFetchCore,
  type WebFetchSsrfReason,
  type WebFetchSsrfCheckResult,
  type WebFetchTerminal,
  type WebFetchOutcome,
  type WebFetchCoreDeps,
  type WebFetchCoreInput,
} from '@client/shared';
