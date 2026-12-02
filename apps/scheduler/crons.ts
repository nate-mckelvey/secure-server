/**
 * apps/scheduler/crons.ts
 *
 * Consolidated cron schedule for the client-scheduler PM2 process.
 * This is the SINGLE source of truth for time-based jobs.
 *
 * Phase: activated in Phase 1.5 (P15-65f). Most cron handlers are stubs in
 * Phase 1.5 and get filled in during Phase 2 as their delivery patterns land.
 *
 * S137 Path BN — natural-tick path now invokes handlers via
 * `triggerCronHandler(name)` from `@client/scheduler-jobs`, which acquires the
 * canonical Redis SETNX trigger-lock (S135 helper) BEFORE running the
 * handler. The Q1=(b) single-acquisition-site decision means apps/web's
 * admin trigger AND this natural-tick path share the same lock; whoever
 * acquires it runs the handler; the loser writes a
 * `cron.<name>.skipped.lock_held` audit row and skips. On Redis-down the
 * Q4=(a) fail-OPEN decision applies: handler runs without lock acquisition
 * + degraded state surfaced as a logger.warn line (no audit row needed —
 * the handler's own completion row carries the canonical observability).
 *
 * Conventions:
 *   - Timezone: America/New_York (set in PM2 ecosystem.config.js TZ env var)
 *   - All times are ET unless noted
 *   - Every job MUST be idempotent (cron may double-fire on PM2 restart)
 *   - Every job MUST log start + end + duration via logger.cronRun()
 *   - Every job MUST handle its own errors (no thrown exceptions to node-cron)
 *   - Long-running jobs (>30s) MUST enqueue BullMQ jobs instead of running inline
 *
 * Adding a new cron:
 *   1. Add the schedule line below in chronological order within its phase block
 *   2. Add the handler in @client/scheduler-jobs (packages/scheduler-jobs/src/handlers/)
 *   3. Document in docs/orchestration-patterns.md under "Pattern A: Cron-Triggered"
 *   4. Update execution-checklist-v5.md to mark which item activates it
 */

import cron from 'node-cron';
import {
  logger,
  SCHEDULED_CRON_JOBS,
  adminScopedQuery,
  planCronRegistrations,
  resolveEffectiveCrons,
  type CronRegistration,
  type EffectiveCron,
  type ScheduledCronJobMeta,
} from '@client/shared';
import { triggerCronHandler } from '@client/scheduler-jobs';
import { db, auditLog as auditLogTable, listCronOverrides } from '@client/db';

// ---------------------------------------------------------------------
// Schedule registry — every cron call below is wrapped in withGuards()
// ---------------------------------------------------------------------

/**
 * Write a `cron.<name>.skipped.lock_held` audit row when the S137 lock guard
 * (inside `triggerCronHandler`) reports contention. Mirrors the canonical
 * scheduler-side audit-write shape from
 * `packages/scheduler-jobs/src/handlers/daily-health-rollup.ts` (adminScopedQuery
 * wrap + db.insert(auditLogTable).values(...) + payload defense-in-depth).
 *
 * Payload defense-in-depth (S88 KEY-MATERIAL-LOGGING-STYLE):
 *   {cronName, blastRadius, secondsRemaining, scheduleHint} ONLY. NO
 *   handler-internal data; NO actor (cron ticks have no human actor).
 */
async function writeCronSkippedLockHeldAuditRow(opts: {
  meta: ScheduledCronJobMeta;
  secondsRemaining: number | null;
}): Promise<void> {
  const auditActionType = `cron.${opts.meta.name.replace(/-/g, '_')}.skipped.lock_held`;
  await adminScopedQuery(`${auditActionType}.audit_write`, async () =>
    db.insert(auditLogTable).values({
      actionType: auditActionType,
      actorUserId: null,
      targetType: 'system',
      targetId: null,
      payloadJson: {
        cronName: opts.meta.name,
        blastRadius: opts.meta.triggerNowBlastRadius,
        secondsRemaining: opts.secondsRemaining,
        scheduleHint: opts.meta.schedule,
      },
      auditReason: `Scheduler natural-tick of cron '${opts.meta.name}' skipped at ${new Date().toISOString()} — Redis SETNX trigger lock held by a concurrent invocation (~${opts.secondsRemaining ?? '?'}s remaining)`,
      createdAt: new Date(),
    })
  );
}

// ---------------------------------------------------------------------
// withGuards: wrap every handler with logging + lock-aware dispatch
//
// NOTE on the legacy advisory lock: MySQL GET_LOCK is per-CONNECTION, which
// means the lock dance would require a long-lived connection that survives
// across `await spec.handler()`. Drizzle's pooled execute() acquires a fresh
// connection each call, so the lock would always be released before the
// handler ran. The S137 Redis SETNX mutex (acquired INSIDE triggerCronHandler)
// supersedes the deferred MySQL GET_LOCK plan + adds cross-PM2-process
// safety the per-connection MySQL approach never had.
// ---------------------------------------------------------------------

async function withGuards(meta: ScheduledCronJobMeta) {
  const startedAt = Date.now();

  try {
    logger.info('cron.start', { name: meta.name, itemRef: meta.itemRef });
    const dispatchResult = await triggerCronHandler(meta.name);

    if (dispatchResult.kind === 'lock_held') {
      // S137 — cross-PM2-process race detected: another invocation holds the
      // lock. Skip this tick + write the canonical audit row.
      logger.info('cron.skipped.lock_held', {
        name: meta.name,
        itemRef: meta.itemRef,
        blastRadius: meta.triggerNowBlastRadius,
        secondsRemaining: dispatchResult.secondsRemaining,
        scheduleHint: meta.schedule,
      });
      try {
        await writeCronSkippedLockHeldAuditRow({
          meta,
          secondsRemaining: dispatchResult.secondsRemaining,
        });
      } catch (auditErr) {
        logger.error('cron.skipped.lock_held.audit_write_failed', {
          name: meta.name,
          error: auditErr instanceof Error ? auditErr.message : String(auditErr),
        });
      }
      return;
    }

    if (dispatchResult.kind === 'redis_unavailable_fail_open') {
      // S137 Q4=(a) fail-OPEN: lock primitive unavailable → handler ran
      // anyway. The handler's own completion audit row is the canonical
      // observability; this branch only surfaces the degraded state via
      // logger.warn (no extra audit row).
      logger.warn('cron.fail_open.redis_unavailable', {
        name: meta.name,
        itemRef: meta.itemRef,
        blastRadius: meta.triggerNowBlastRadius,
        durationMs: dispatchResult.durationMs,
      });
    }

    if (dispatchResult.kind === 'handler_threw') {
      logger.cronRun({
        name: meta.name,
        durationMs: Date.now() - startedAt,
        itemRef: meta.itemRef,
        outcome: 'error',
      });
      logger.error('cron.error', {
        name: meta.name,
        durationMs: Date.now() - startedAt,
        lockAcquired: dispatchResult.lockAcquired,
        error: dispatchResult.error.message,
        stack: dispatchResult.error.stack,
      });
      // DO NOT rethrow — node-cron will hide the error in the next tick anyway.
      return;
    }

    // dispatchResult.kind is 'ok' (lock acquired) OR
    // 'redis_unavailable_fail_open' (handler ran without lock). Both
    // represent a successful tick from the scheduler's POV.
    logger.cronRun({
      name: meta.name,
      durationMs: Date.now() - startedAt,
      itemRef: meta.itemRef,
      outcome: 'ok',
    });
  } catch (err) {
    // Defense-in-depth — triggerCronHandler only throws UnknownCronHandlerError
    // (boot-time validation already ruled that out) or a runtime panic.
    logger.cronRun({
      name: meta.name,
      durationMs: Date.now() - startedAt,
      itemRef: meta.itemRef,
      outcome: 'error',
    });
    logger.error('cron.error', {
      name: meta.name,
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
  }
}

// ---------------------------------------------------------------------
// Registration: code schedule + runtime overrides, reconciled every 60s
// ---------------------------------------------------------------------

/**
 * How often the scheduler re-reads scheduled_cron_overrides. A builder's
 * pause / resume / reschedule (builder MCP) takes effect within this window.
 */
const OVERRIDE_RECONCILE_INTERVAL_MS = 60_000;

const registered = new Map<string, { task: cron.ScheduledTask; reg: CronRegistration }>();

/**
 * Read the effective cron set. On a DB failure, return null: the caller
 * keeps whatever is registered (fail-static) rather than dropping every
 * cron or reverting overrides because one read failed.
 */
async function readEffectiveCrons(): Promise<EffectiveCron[] | null> {
  try {
    const overrides = await listCronOverrides();
    return resolveEffectiveCrons(SCHEDULED_CRON_JOBS, overrides);
  } catch (err) {
    logger.warn('scheduler.overrides.read_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function register(effective: EffectiveCron): void {
  let meta: ScheduledCronJobMeta = effective.meta;
  if (!cron.validate(meta.schedule)) {
    // Writers validate before saving, so this is a corrupt row — run on the
    // code schedule rather than not at all.
    logger.error('scheduler.override.invalid_schedule', {
      name: meta.name,
      schedule: meta.schedule,
      fallback: effective.codeSchedule,
    });
    meta = { ...meta, schedule: effective.codeSchedule, timezone: effective.codeTimezone };
  }
  const task = cron.schedule(meta.schedule, () => withGuards(meta), { timezone: meta.timezone });
  registered.set(meta.name, { task, reg: { schedule: meta.schedule, timezone: meta.timezone } });
  logger.info('scheduler.registered', {
    name: meta.name,
    schedule: meta.schedule,
    timezone: meta.timezone,
    phase: meta.phase,
    overridden: effective.override !== null,
  });
}

function unregister(name: string, why: string): void {
  registered.get(name)?.task.stop();
  registered.delete(name);
  logger.info('scheduler.unregistered', { name, why });
}

export async function reconcileCronRegistrations(): Promise<void> {
  const effective = await readEffectiveCrons();
  if (!effective) return;
  const current = new Map([...registered].map(([name, r]) => [name, r.reg]));
  const plan = planCronRegistrations(current, effective);
  const byName = new Map(effective.map((c) => [c.meta.name, c]));
  for (const name of plan.stop) unregister(name, 'paused_or_removed');
  for (const name of plan.restart) {
    unregister(name, 'rescheduled');
    register(byName.get(name)!);
  }
  for (const name of plan.start) register(byName.get(name)!);
}

export async function startScheduler() {
  logger.info('scheduler.boot', {
    pid: process.pid,
    tz: process.env.TZ ?? 'unset',
    activeJobs: SCHEDULED_CRON_JOBS.length,
  });

  // Code schedules must always be valid — a bad one is a deploy bug.
  for (const meta of SCHEDULED_CRON_JOBS) {
    if (!cron.validate(meta.schedule)) {
      logger.error('scheduler.invalid-schedule', { spec: meta });
      throw new Error(`Invalid cron schedule for ${meta.name}: ${meta.schedule}`);
    }
  }

  // Boot: with overrides when the DB answers, else the code schedules.
  const effective = (await readEffectiveCrons()) ?? resolveEffectiveCrons(SCHEDULED_CRON_JOBS, []);
  for (const c of effective) {
    if (c.enabled) register(c);
    else logger.info('scheduler.paused_at_boot', { name: c.meta.name });
  }

  setInterval(() => {
    void reconcileCronRegistrations();
  }, OVERRIDE_RECONCILE_INTERVAL_MS);

  // Graceful shutdown — flush logs, release DB connections
  const shutdown = async (signal: string) => {
    logger.info('scheduler.shutdown', { signal });
    // node-cron does not expose a global stop, but PM2 will SIGKILL after grace
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// Boot when run directly (PM2 entry point uses this file's index.ts wrapper)
if (require.main === module) {
  void startScheduler();
}
