/**
 * apps/web/app/admin/queues/_lib/action-types.ts
 *
 * Typed errors + result shapes for the S132 admin BullMQ mutation Server
 * Actions (FIRST mutation surface over the S131 live-state observability
 * substrate; FIFTH data point for the S80 first-mutation pattern; FIRST data
 * point for the LIVE-STATE-MUTATION-SURFACE pattern element).
 *
 * Lives in a separate non-'use server' file because Next.js refuses to
 * compile a 'use server' file that exports anything other than async
 * functions — and the actions need to throw typed errors that the client
 * components also reference for typed result narrowing.
 *
 * 4 actions, all sharing the discriminated `SerializedActionResult` shape:
 *
 *   - retryFailedJobAction    — retry a single failed job by jobId
 *   - clearFailedJobsAction   — clear ALL failed jobs from a queue (type-to-confirm)
 *   - pauseQueueAction        — set the BullMQ paused flag (workers stop picking jobs)
 *   - resumeQueueAction       — clear the BullMQ paused flag
 *
 * pause↔resume is a reversible-pair per S87 codification; bundling saves N×
 * overhead vs splitting + makes fat-finger ops recoverable in-UI without raw
 * Redis commands.
 *
 * The type-to-confirm guardrail applies to clearFailedJobsAction ONLY (high-
 * blast destructive: removes the Redis-side failed state for ALL failed jobs
 * across the queue; audit_log dead_letter rows from the S121 factory DO
 * survive). Retry / pause / resume are bounded blast + reversible: retry
 * just re-queues one job; pause/resume flip a flag.
 *
 * Server-side validation:
 *   - InvalidQueueNameError   — queueName not in ORCHESTRATOR_QUEUE_NAMES (defense
 *                               against crafted POSTs)
 *   - InvalidJobIdError       — jobId empty/whitespace OR job not found in Redis
 *   - InvalidConfirmationError — clearFailedJobs type-to-confirm input did not match
 *                                queueName (case-insensitive trim()-normalized)
 *   - QueueOperationFailedError — BullMQ op threw unexpectedly
 *
 * Audit payload defense-in-depth (S88 / KEY-MATERIAL-LOGGING-STYLE):
 *   ONLY {queueName, jobId?, idempotencyKey?, counts*, actorUserId, actorEmail,
 *         durationMs?}. NEVER raw job data, payload contents, or stack-trace
 *   excerpts. Audit_log payload IS the forensic trail; admin queries JOIN by
 *   targetType='bullmq_queue' AND targetId=<derived> per the S121 dead-letter
 *   payload contract.
 *
 * @see apps/web/app/admin/queues/actions.ts (consumer)
 * @see apps/web/app/admin/queues/_components/live-queues.tsx (S131 sibling — read side)
 * @see apps/worker/src/orchestrators/_lib/dlq-handler-factory.ts (S121 — DLQ audit shape we mirror)
 */

import type { OrchestratorQueueName } from '@client/shared';

export type BullmqMutationKind =
  | 'retry_failed_job'
  | 'clear_failed_jobs'
  | 'pause_queue'
  | 'resume_queue';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class InvalidQueueNameError extends Error {
  constructor(public readonly rawValue: unknown) {
    super(
      `queueName must be one of the canonical orchestrator queue names (got ${JSON.stringify(rawValue)})`
    );
    this.name = 'InvalidQueueNameError';
  }
}

export class InvalidJobIdError extends Error {
  constructor(
    public readonly rawValue: unknown,
    public readonly queueName: string,
    public readonly reason: 'empty' | 'not_found'
  ) {
    super(
      reason === 'empty'
        ? `jobId is required and must be a non-empty string (queue=${queueName})`
        : `jobId not found in queue ${queueName} (got ${JSON.stringify(rawValue)})`
    );
    this.name = 'InvalidJobIdError';
  }
}

export class InvalidConfirmationError extends Error {
  constructor(public readonly queueName: string) {
    super(
      `type-to-confirm input did not match queue name '${queueName}'; clear failed jobs rejected`
    );
    this.name = 'InvalidConfirmationError';
  }
}

export class QueueOperationFailedError extends Error {
  constructor(
    public readonly kind: BullmqMutationKind,
    public readonly queueName: string,
    public readonly underlying?: string
  ) {
    super(`BullMQ ${kind} failed on queue '${queueName}'${underlying ? ` (${underlying})` : ''}`);
    this.name = 'QueueOperationFailedError';
  }
}

// ---------------------------------------------------------------------------
// Result shapes — one discriminated `kind` per action so the modal can render
// per-variant success blocks (e.g. clearFailedJobs shows counts; retry shows
// jobId echo).
// ---------------------------------------------------------------------------

export interface RetryFailedJobOkResult {
  ok: true;
  kind: 'retry_failed_job';
  queueName: OrchestratorQueueName;
  jobId: string;
  message: string;
}

export interface ClearFailedJobsOkResult {
  ok: true;
  kind: 'clear_failed_jobs';
  queueName: OrchestratorQueueName;
  failedCountBefore: number;
  jobsCleared: number;
  durationMs: number;
  message: string;
}

export interface PauseQueueOkResult {
  ok: true;
  kind: 'pause_queue';
  queueName: OrchestratorQueueName;
  message: string;
}

export interface ResumeQueueOkResult {
  ok: true;
  kind: 'resume_queue';
  queueName: OrchestratorQueueName;
  message: string;
}

export type SerializedActionResult =
  | RetryFailedJobOkResult
  | ClearFailedJobsOkResult
  | PauseQueueOkResult
  | ResumeQueueOkResult
  | { ok: false; name: string; message: string };
