/**
 * apps/web/app/admin/scheduler-crons/actions.ts — S135 Path BL scheduler-cron
 * trigger-now admin mutation surface.
 *
 * S137 Path BN refactor: lock acquisition moved INSIDE `triggerCronHandler`
 * (the `@client/scheduler-jobs` dispatch) per Q1=(b) so BOTH callers (this
 * Server Action AND apps/scheduler's natural-tick path) share a single
 * canonical acquisition site. The Server Action no longer calls
 * `acquireCronTriggerLock` directly — it consumes the discriminated
 * `LockGuardResult` variant returned from `triggerCronHandler` and
 * translates each variant to the appropriate audit row + UI signal.
 *
 * Fail-OPEN on Redis unavailable (Q4=(a) decision; applies uniformly to
 * BOTH callers via the shared dispatch): when REDIS_URL is unset OR the
 * lock primitive throws an infrastructure error, the handler runs WITHOUT
 * lock acquisition. The Server Action writes a `.ok` audit row with
 * `lockAcquired: false` in the payload and returns the result with the
 * same flag so the UI can surface an amber warning banner. The pre-S137
 * design (S135) of admin-side fail-CLOSED on Redis-down was an artifact
 * of acquisition site; the asymmetry collapses under Q1=(b).
 *
 * Lock contention (lock_held) is still fail-CLOSED for both callers
 * (admin sees the locked-variant banner; scheduler natural-tick skips +
 * writes the `cron.<name>.skipped.lock_held` audit row). This is the
 * canonical race-window protection S135 introduced.
 *
 * S132 + S135 sub-class elements preserved:
 *   - requireDataStreamAccess gate
 *   - typeToConfirm coercion + case-insensitive trim()-normalized compare
 *   - audit_log defense-in-depth payload contract
 *   - per-action discriminated SerializedActionResult
 *   - Sentry breadcrumb levels: INFO for ok + lock-held; WARNING for handler-throw
 *
 * @see apps/web/app/admin/scheduler-crons/page.tsx (consumer; S133 read-side companion)
 * @see apps/web/app/admin/scheduler-crons/_lib/action-types.ts (typed errors + result shape)
 * @see packages/scheduler-jobs/src/with-lock-guard.ts (S137 lock-guard helper)
 * @see packages/scheduler-jobs/src/dispatch.ts (S137 lock-aware dispatch)
 * @see apps/web/app/admin/queues/actions.ts (S132 canonical clone-from)
 */

'use server';

import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

import { requireDataStreamAccess } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import {
  logger,
  SCHEDULED_CRON_JOBS,
  findScheduledCronJob,
  type CronTriggerNowBlastRadius,
} from '@client/shared';
import { triggerCronHandler } from '@client/scheduler-jobs';

import {
  CronNameUnknownError,
  MissingTypeToConfirmError,
  TypeToConfirmMismatchError,
  CronTriggerLockHeldError,
  CronHandlerThrewError,
  type SerializedActionResult,
} from './_lib/action-types';
import { makeActionErrorMapper, RAW_INTERNAL_ERROR } from '@/lib/action-errors';
import { typedConfirmMatches } from '@/lib/typed-confirm';

const REVALIDATE_PATH = '/admin/scheduler-crons';

function coerceCronName(raw: unknown): string {
  if (typeof raw !== 'string') throw new CronNameUnknownError(raw);
  const trimmed = raw.trim();
  if (!findScheduledCronJob(trimmed)) throw new CronNameUnknownError(raw);
  return trimmed;
}

const toActionError = makeActionErrorMapper(
  [
    CronNameUnknownError,
    MissingTypeToConfirmError,
    TypeToConfirmMismatchError,
    CronTriggerLockHeldError,
    CronHandlerThrewError,
  ],
  RAW_INTERNAL_ERROR
);

export async function triggerNowAction(
  _prev: SerializedActionResult | null,
  formData: FormData
): Promise<SerializedActionResult> {
  let cronName = '';
  let blastRadius: CronTriggerNowBlastRadius = 'none';
  try {
    const founder = await requireDataStreamAccess(REVALIDATE_PATH);
    cronName = coerceCronName(formData.get('cronName'));
    const meta = findScheduledCronJob(cronName);
    if (!meta) throw new CronNameUnknownError(cronName);
    blastRadius = meta.triggerNowBlastRadius;

    if (blastRadius === 'high') {
      const confirmRaw = String(formData.get('typeToConfirm') ?? '');
      if (confirmRaw.trim().length === 0) {
        throw new MissingTypeToConfirmError(cronName);
      }
      if (!typedConfirmMatches(confirmRaw, cronName, { caseInsensitive: true })) {
        throw new TypeToConfirmMismatchError(cronName);
      }
    }

    const dispatchResult = await triggerCronHandler(cronName);

    if (dispatchResult.kind === 'lock_held') {
      await auditLog({
        actionType: 'admin.scheduler-cron.trigger-now.rejected.lock_held',
        actorUserId: founder.id,
        targetType: 'scheduler_cron',
        targetId: 0,
        payload: {
          cronName,
          blastRadius,
          secondsRemaining: dispatchResult.secondsRemaining,
          actorUserId: founder.id,
        },
        auditReason: `Admin (${founder.email}) attempted trigger-now on cron ${cronName} but the lock is held (~${dispatchResult.secondsRemaining ?? '?'}s remaining)`,
      });

      logger.info('admin.scheduler-cron.trigger-now.locked', {
        cronName,
        blastRadius,
        secondsRemaining: dispatchResult.secondsRemaining,
        actorUserId: founder.id,
      });

      Sentry.addBreadcrumb({
        category: 'admin.scheduler-cron',
        level: 'info',
        message: `admin.scheduler-cron.trigger-now.locked cron=${cronName} secondsRemaining=${dispatchResult.secondsRemaining ?? '?'} actor=${founder.email}`,
        data: {
          cronName,
          blastRadius,
          secondsRemaining: dispatchResult.secondsRemaining,
          actorUserId: founder.id,
        },
      });

      revalidatePath(REVALIDATE_PATH);

      return {
        ok: true,
        kind: 'trigger-now-locked',
        cronName,
        secondsRemaining: dispatchResult.secondsRemaining,
        message:
          dispatchResult.secondsRemaining !== null
            ? `Another invocation of cron '${cronName}' is in flight (~${dispatchResult.secondsRemaining}s remaining on the lock). Retry once it completes.`
            : `Another invocation of cron '${cronName}' is in flight; the lock TTL has not yet expired. Retry shortly.`,
      };
    }

    if (dispatchResult.kind === 'handler_threw') {
      const durationMs = dispatchResult.durationMs;
      const lockAcquired = dispatchResult.lockAcquired;
      const handlerMessage = dispatchResult.error.message;

      await auditLog({
        actionType: 'admin.scheduler-cron.trigger-now.failed',
        actorUserId: founder.id,
        targetType: 'scheduler_cron',
        targetId: 0,
        payload: {
          cronName,
          blastRadius,
          durationMs,
          lockAcquired,
          actorUserId: founder.id,
        },
        auditReason: `Admin (${founder.email}) trigger-now of cron ${cronName} FAILED in ${durationMs}ms — handler threw`,
      });

      logger.error('admin.scheduler-cron.trigger-now.failed', {
        cronName,
        blastRadius,
        durationMs,
        lockAcquired,
        actorUserId: founder.id,
        error: handlerMessage,
      });

      Sentry.addBreadcrumb({
        category: 'admin.scheduler-cron',
        level: 'warning',
        message: `admin.scheduler-cron.trigger-now.failed cron=${cronName} blastRadius=${blastRadius} durationMs=${durationMs} lockAcquired=${lockAcquired} actor=${founder.email}`,
        data: {
          cronName,
          blastRadius,
          durationMs,
          lockAcquired,
          actorUserId: founder.id,
        },
      });

      throw new CronHandlerThrewError(cronName, handlerMessage);
    }

    // dispatchResult.kind is 'ok' (lock acquired + handler ran) OR
    // 'redis_unavailable_fail_open' (handler ran without the lock per the
    // Q4=(a) fail-OPEN decision). Either way the handler completed; the
    // distinguishing signal is `lockAcquired`.
    const durationMs = dispatchResult.durationMs;
    const lockAcquired = dispatchResult.lockAcquired;

    await auditLog({
      actionType: 'admin.scheduler-cron.trigger-now.ok',
      actorUserId: founder.id,
      targetType: 'scheduler_cron',
      targetId: 0,
      payload: {
        cronName,
        blastRadius,
        durationMs,
        lockAcquired,
        actorUserId: founder.id,
      },
      auditReason: `Admin (${founder.email}) trigger-now of cron ${cronName} (blastRadius=${blastRadius}) completed in ${durationMs}ms${lockAcquired ? '' : ' [fail-open: Redis unavailable]'}`,
    });

    logger.info('admin.scheduler-cron.trigger-now.ok', {
      cronName,
      blastRadius,
      durationMs,
      lockAcquired,
      actorUserId: founder.id,
    });

    Sentry.addBreadcrumb({
      category: 'admin.scheduler-cron',
      level: 'info',
      message: `admin.scheduler-cron.trigger-now.ok cron=${cronName} blastRadius=${blastRadius} durationMs=${durationMs} lockAcquired=${lockAcquired} actor=${founder.email}`,
      data: {
        cronName,
        blastRadius,
        durationMs,
        lockAcquired,
        actorUserId: founder.id,
      },
    });

    revalidatePath(REVALIDATE_PATH);

    const message = lockAcquired
      ? `Cron '${cronName}' (blastRadius=${blastRadius}) triggered manually and completed in ${durationMs}ms. The handler's own audit row (e.g. cron.<name>.completed) is the verification of side-effects.`
      : `Cron '${cronName}' (blastRadius=${blastRadius}) triggered manually and completed in ${durationMs}ms but the Redis lock was unavailable; the handler ran fail-OPEN without cross-PM2-process reentrancy protection. Check REDIS_URL + Redis health.`;

    return {
      ok: true,
      kind: 'trigger-now-ok',
      cronName,
      blastRadius,
      durationMs,
      lockAcquired,
      message,
    };
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'admin.scheduler-cron.trigger-now', cronName, blastRadius },
    });
    return toActionError(err);
  }
}

/**
 * Pure helper exported for the page-side conditional render — keeps the
 * registry the single source of truth for whether type-to-confirm is
 * required. Re-exported here so the modal client component can import it
 * without pulling the action module.
 */
export async function listCronTriggerOptions() {
  return SCHEDULED_CRON_JOBS.map((meta) => ({
    name: meta.name,
    blastRadius: meta.triggerNowBlastRadius,
  }));
}
