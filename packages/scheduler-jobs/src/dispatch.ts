/**
 * packages/scheduler-jobs/src/dispatch.ts
 *
 * Single source of truth for the cron-name → handler dispatch.
 * Lock acquisition lives INSIDE `triggerCronHandler` so BOTH callers
 * (admin trigger Server Action + scheduler natural tick) share a single
 * canonical acquisition site. Returns a discriminated `LockGuardResult`
 * variant the caller pattern-matches on for audit-row + UI-state wiring.
 *
 * Consumers:
 *   - apps/scheduler/crons.ts (boot-time registration; node-cron triggers
 *     each handler on its schedule via `triggerCronHandler(name)`)
 *   - apps/web/app/admin/scheduler-crons/actions.ts (admin trigger-now
 *     Server Action; calls `triggerCronHandler(name)` directly — no
 *     separate lock-acquisition step at the call site)
 *
 * Adding a handler:
 *   1. Add the handler entry to CRON_HANDLERS below.
 *   2. Add the metadata entry to `packages/shared/src/scheduled-cron-jobs.ts`
 *      with a `triggerNowBlastRadius` classification.
 *   3. Both apps re-resolve via the workspace symlink; no other wiring needed.
 *
 * Keys MUST match `ScheduledCronJobMeta.name` values exactly.
 */

import { runDailyHealthRollup } from './handlers/daily-health-rollup';
import { runCleanupTokensSweep } from './handlers/cleanup-tokens';
import { runDailyAuditLogRedaction } from './handlers/daily-audit-log-redaction';
import { runConfigDriftCheck } from './handlers/config-drift-check';
import {
  withCronTriggerLockGuard,
  type LockGuardResult,
  type WithCronTriggerLockGuardOptions,
} from './with-lock-guard';

export const CRON_HANDLERS: Record<string, () => Promise<void>> = {
  'daily-health-rollup': runDailyHealthRollup,
  'cleanup-tokens': runCleanupTokensSweep,
  'daily-audit-log-redaction': runDailyAuditLogRedaction,
  'config-drift-check': runConfigDriftCheck,
};

export function isKnownCronName(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(CRON_HANDLERS, name);
}

export class UnknownCronHandlerError extends Error {
  constructor(name: string) {
    super(`No cron handler registered for name '${name}'`);
    this.name = 'UnknownCronHandlerError';
  }
}

/**
 * Invoke the named cron handler guarded by the canonical Redis SETNX
 * trigger-lock (`packages/shared/src/scheduler-cron-trigger-lock.ts`).
 * Returns a discriminated `LockGuardResult` variant — the caller is
 * responsible for translating each variant into the appropriate audit row +
 * UI / log signal (see consumers above for canonical shapes).
 *
 * Throws `UnknownCronHandlerError` if no handler is registered for the given
 * name (defense against crafted-input dispatch). All lock + handler errors
 * are wrapped inside the discriminated result; the only throw path is the
 * unknown-name guard.
 */
export async function triggerCronHandler(
  name: string,
  opts: WithCronTriggerLockGuardOptions = {}
): Promise<LockGuardResult> {
  const handler = CRON_HANDLERS[name];
  if (!handler) {
    throw new UnknownCronHandlerError(name);
  }
  return withCronTriggerLockGuard(name, handler, opts);
}
