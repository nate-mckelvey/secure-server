/**
 * @client/shared — barrel export
 *
 * Cross-app utilities. Anything imported by 2+ apps lives here.
 * Per-app utilities stay inside that app's source.
 */

export * from './logger';
export * from './sentry';
export * from './devjock';
export * from './ai-provider';
export * from './client-config';
export * from './config-drift';
export * from './spend-ceilings';
export * from './ledgered-agent-call';
export * from './session-title';
export * from './admin';
export * from './tenant';
export * from './chat';
export * from './queue';
export * from './scheduled-cron-jobs';
export * from './cron-overrides';
export * from './business-day-window';
export * from './audit-log-redaction-rules';
export * from './production-health-substrates';
export * from './scheduler-cron-trigger-lock';
export * from './email/send';
export * from './crypto';
export * from './account-security-tokens';
export * from './encryption';
export * from './totp';
export * from './two-factor';
export * from './webauthn';
export * from './trusted-device';
export * from './push';
export * from './truncate-client-ip';
export * from './per-ip-rate-limit';
export * from './credentials-password';
export * from './credentials-password-reset-tokens';
export * from './client-connection-crypto';
// web-fetch-core's extractTitle is barrel-exported under the alias
// extractHtmlTitle (the apps/web shim re-aliases it back, so the old
// import path is unchanged).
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
  extractTitle as extractHtmlTitle,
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
} from './web-fetch-core';
