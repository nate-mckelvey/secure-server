/**
 * @client/scheduler-jobs - barrel export.
 *
 * Workspace package holding the scheduler-cron handler functions + the
 * dispatch map. Consumed by BOTH apps/scheduler (boot-time registration via
 * CRON_HANDLERS) AND apps/web (admin trigger-now Server Action) via
 * `triggerCronHandler(name)`.
 *
 * `triggerCronHandler(name)` returns a discriminated `LockGuardResult`
 * variant (lock acquired inside the dispatch so BOTH callers share a single
 * canonical acquisition site).
 *
 * Why a dedicated package (and not a cross-app import):
 *   - apps/web's /admin/scheduler-crons trigger-now Server Action needs to
 *     dispatch to the same handler the scheduler registers per tick.
 *   - Importing from apps/scheduler into apps/web would (a) bundle scheduler-
 *     only deps (node-cron, dotenv) into the web bundle, and (b) introduce a
 *     layering smell (apps/web -> apps/scheduler).
 *   - A dedicated package is the cleanest separation + future-proof for any
 *     future consumer of the handlers.
 *
 * The dispatch layer is the canonical entry point for non-scheduler
 * consumers - never call the handler functions directly when you want
 * name-based dispatch; use `triggerCronHandler(name)`.
 */

export {
  CRON_HANDLERS,
  triggerCronHandler,
  isKnownCronName,
  UnknownCronHandlerError,
} from './dispatch';
export {
  withCronTriggerLockGuard,
  type LockGuardResult,
  type WithCronTriggerLockGuardOptions,
} from './with-lock-guard';
export { runDailyHealthRollup } from './handlers/daily-health-rollup';
export {
  runFounderCostDigest,
  computeFounderCostDigest,
  computeDigestWindows,
  renderFounderCostDigestEmailText,
  isAnomalousSpend,
  type FounderCostDigest,
  type FounderCostDigestRunResult,
  type DigestEmailOutcome,
} from './handlers/founder-cost-digest';
export { runCleanupTokensSweep } from './handlers/cleanup-tokens';
export { runDailyAuditLogRedaction } from './handlers/daily-audit-log-redaction';
export { runConfigDriftCheck } from './handlers/config-drift-check';
