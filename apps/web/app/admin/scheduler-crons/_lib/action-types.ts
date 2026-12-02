/**
 * apps/web/app/admin/scheduler-crons/_lib/action-types.ts
 *
 * S135 Path BL — typed errors + result shape for the NEW scheduler-cron
 * trigger-now Server Action. Lives in a separate non-'use server' file
 * because Next.js refuses to compile a 'use server' file that exports
 * anything other than async functions.
 *
 * NEW LIVE-STATE-MUTATION-SURFACE pattern point N=2 (S132 N=1 was BullMQ
 * mutation; this S135 N=2 is scheduler-cron mutation). 3 NEW sub-class
 * elements over the S132 baseline:
 *   (1) Reentrancy guard via Redis SETNX mutex per cron name (cross-PM2-
 *       process; apps/web + apps/scheduler are distinct processes).
 *   (2) Per-handler blast-radius classification ('none' / 'low' / 'high')
 *       drives the type-to-confirm guardrail.
 *   (3) Cross-app handler dispatch via @client/scheduler-jobs (S135 NEW
 *       workspace package; single source of truth for the dispatch).
 *
 * Per S88 audit payload defense-in-depth (KEY-MATERIAL-LOGGING-STYLE):
 *   payload contains ONLY {cronName, blastRadius, durationMs, actorUserId,
 *   secondsRemaining?}. NEVER cron handler internals (prospect rows, email
 *   addresses, target IDs). Tests assert no '@' / 'token' / 'secret' /
 *   'password' markers in the serialized payload.
 *
 * @see apps/web/app/admin/scheduler-crons/actions.ts (consumer)
 * @see packages/shared/src/scheduler-cron-trigger-lock.ts (sibling lock helper)
 * @see apps/web/app/admin/queues/_lib/action-types.ts (S132 canonical clone-from)
 */

import type { CronTriggerNowBlastRadius } from '@client/shared';

export class CronNameUnknownError extends Error {
  constructor(public readonly rawValue: unknown) {
    super(
      `cronName must be one of the registered scheduled cron names (got ${JSON.stringify(rawValue)})`
    );
    this.name = 'CronNameUnknownError';
  }
}

export class MissingTypeToConfirmError extends Error {
  constructor(public readonly cronName: string) {
    super(
      `type-to-confirm input is required for high-blast cron '${cronName}' (got empty/whitespace)`
    );
    this.name = 'MissingTypeToConfirmError';
  }
}

export class TypeToConfirmMismatchError extends Error {
  constructor(public readonly cronName: string) {
    super(`type-to-confirm input did not match cron name '${cronName}'; trigger-now rejected`);
    this.name = 'TypeToConfirmMismatchError';
  }
}

export class CronTriggerLockHeldError extends Error {
  constructor(
    public readonly cronName: string,
    public readonly secondsRemaining: number | null
  ) {
    super(
      `Another invocation of cron '${cronName}' is in flight; trigger-now ` +
        `rejected${secondsRemaining !== null ? ` (lock TTL ~${secondsRemaining}s remaining)` : ''}`
    );
    this.name = 'CronTriggerLockHeldError';
  }
}

export class CronHandlerThrewError extends Error {
  constructor(
    public readonly cronName: string,
    public readonly underlying?: string
  ) {
    super(
      `Cron handler '${cronName}' threw during admin trigger-now${
        underlying ? ` (${underlying})` : ''
      }`
    );
    this.name = 'CronHandlerThrewError';
  }
}

export interface TriggerNowOkResult {
  ok: true;
  kind: 'trigger-now-ok';
  cronName: string;
  blastRadius: CronTriggerNowBlastRadius;
  durationMs: number;
  message: string;
  /**
   * S137 — `false` when the Redis SETNX lock could not be acquired (REDIS_URL
   * unset or Redis unavailable) and the handler ran fail-OPEN per the
   * Q4=(a) decision. UI surfaces an amber warning banner; audit payload
   * carries the same flag so operational forensic trail records the
   * degraded run. Always `true` on the canonical happy path.
   */
  lockAcquired: boolean;
}

export interface TriggerNowLockHeldResult {
  ok: true;
  kind: 'trigger-now-locked';
  cronName: string;
  secondsRemaining: number | null;
  message: string;
}

export type SerializedActionResult =
  | TriggerNowOkResult
  | TriggerNowLockHeldResult
  | { ok: false; name: string; message: string };
