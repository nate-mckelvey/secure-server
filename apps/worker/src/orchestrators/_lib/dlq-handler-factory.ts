/**
 * apps/worker/src/orchestrators/_lib/dlq-handler-factory.ts
 *
 * Shared factory for the worker's dead-letter handlers — one per queue:
 * gdpr-erasure and cleanup-tokens (`<queue>-dlq.ts` beside each
 * orchestrator). Each handler is a thin config object; a change to the
 * payload, email or Sentry shape is a one-file edit here.
 *
 * The invariants implemented once inside the factory closure:
 *
 *   (1) audit_log row INSERT via @client/db at `config.actionType`. Per-
 *       queue payload subfields are merged via `config.buildPayload`. The
 *       INSERT is wrapped in try/catch — if it itself fails, Sentry
 *       captures `<area>.audit_failed` and the handler continues
 *       (never re-throws).
 *
 *   (2) Admin notification email via Resend — env-gated on
 *       RESEND_ADMIN_NOTIFICATION_ADDRESS with RESEND_FROM_ADDRESS
 *       fallback. If neither is set, the email is SKIPPED cleanly + a
 *       Sentry FATAL breadcrumb mentions the skip + the audit row is
 *       STILL written. If sendEmail returns ok:false, Sentry captures
 *       `<area>.admin_notify_failed`. If sendEmail unexpectedly throws,
 *       Sentry captures `<area>.admin_notify_threw`. In all branches,
 *       the handler never re-throws.
 *
 *   (3) Sentry FATAL breadcrumb + captureException(err) tagged with
 *       `area: config.area`. Admin Sentry dashboards filter by this tag
 *       — drift here would break the per-queue dashboard surface.
 *
 * The DLQ-NEVER-THROWS-CONTRACT (codified S119) is load-bearing. The
 * `.catch` on the fire-and-forget invocation in apps/worker/index.ts
 * depends on it. ALL I/O in the factory closure is wrapped in try/catch.
 *
 * Future DLQ handlers MUST be created via this factory (codified at S121:
 * memory composition decision #36). Do not clone the S90 shape directly.
 *
 * @see apps/worker/src/orchestrators/gdpr-erasure-dlq.ts (a typical call site)
 */

import * as Sentry from '@sentry/node';
import { logger, sendEmail } from '@client/shared';
import { db, auditLog as auditLogTable } from '@client/db';

/**
 * Bumped when the factory's shared invariants change in a way that
 * downstream consumers might need to verify against (e.g. payload shape,
 * Sentry tag shape, audit row column shape).
 */
export const DLQ_HANDLER_FACTORY_VERSION = 1;

export interface DeadLetterHandlerOpts<TJobData> {
  /** BullMQ job data — the per-queue inputs. */
  jobData: TJobData;
  /** BullMQ jobId for log correlation. */
  jobId?: string | undefined;
  /** Number of attempts BullMQ tried before giving up (1-based). */
  attemptsMade: number;
  /** The final error that exhausted BullMQ retries. */
  error: Error;
  /** Optional env override for unit tests. */
  env?: Record<string, string | undefined>;
}

export interface BuildPayloadOpts<TJobData> {
  jobData: TJobData;
  idempotencyKey: string;
  jobId: string | null;
  attemptsMade: number;
  lastError: string;
}

export interface BuildEmailBodyOpts<TJobData> {
  jobData: TJobData;
  idempotencyKey: string;
  jobId: string | null;
  attemptsMade: number;
  lastError: string;
}

export interface BuildAuditReasonOpts<TJobData> {
  jobData: TJobData;
  attemptsMade: number;
  lastError: string;
}

export interface DeadLetterHandlerConfig<TJobData> {
  /**
   * Sentry tag suffix (e.g. `orchestrator.gdpr_erasure.dead_letter`).
   * Used verbatim as the `area` tag on Sentry.captureException + as the
   * suffix base for the `audit_failed` / `admin_notify_failed` /
   * `admin_notify_threw` sub-tags.
   *
   * SENTRY-TAG-SHAPE-DRIFT FOOTGUN (S121): any drift here breaks the
   * Sentry dashboard's per-queue filtering. Hard-coded on the call-site
   * config object — do not derive at runtime.
   */
  area: string;
  /**
   * audit_log row's action_type column. Typically same as `area`.
   * AUDIT-ROW-SHAPE-DRIFT FOOTGUN (S121): downstream queries filter by
   * this column; do not change the shape without an audit-trail review.
   */
  actionType: string;
  /**
   * Sentry breadcrumb category — typically the `area` without the
   * `.dead_letter` suffix (e.g. `orchestrator.gdpr_erasure`).
   */
  sentryCategory: string;
  /**
   * Resolves the audit row's `targetType`, `targetId`, and `actorUserId`
   * from per-queue jobData: a typed id with an actor (gdpr-erasure, the
   * per-row queues) or the system sentinel with no id (cleanup-tokens).
   */
  resolveTarget: (jobData: TJobData) => {
    targetType: string;
    targetId: number | null;
    actorUserId: number | null;
  };
  /** Builds the cascade idempotencyKey (used in audit + email + Sentry). */
  buildIdempotencyKey: (jobData: TJobData) => string;
  /**
   * Per-queue payload fields beyond the shared core (idempotencyKey,
   * jobId, attemptsMade, lastError). The factory writes the shared fields
   * via the standard shape; per-queue extras (clientId, orderId, pattern,
   * sunkCostUsd, etc.) come from this hook.
   */
  buildPayload: (opts: BuildPayloadOpts<TJobData>) => Record<string, unknown>;
  /** Email subject line. */
  buildEmailSubject: (jobData: TJobData) => string;
  /** Email body (plain text). */
  buildEmailBody: (opts: BuildEmailBodyOpts<TJobData>) => string;
  /** Resend tags (cascade_kind + per-queue identifiers). */
  buildEmailTags: (jobData: TJobData, idempotencyKey: string) => Record<string, string>;
  /** Per-queue structured-logger context fields beyond the shared core. */
  buildLoggerFields: (jobData: TJobData) => Record<string, unknown>;
  /** Per-queue Sentry `extra` fields beyond the shared core. */
  buildSentryExtra: (jobData: TJobData) => Record<string, unknown>;
  /** auditReason text (free-form admin-facing summary on the audit row). */
  buildAuditReason: (opts: BuildAuditReasonOpts<TJobData>) => string;
}

/**
 * Factory: returns a per-queue dead-letter handler closure that
 * implements the 3 shared invariants verbatim. Drop-in compatible with
 * the existing 7 handler signatures + the worker.on('failed') call sites
 * in apps/worker/index.ts.
 */
export function createDeadLetterHandler<TJobData>(
  config: DeadLetterHandlerConfig<TJobData>
): (opts: DeadLetterHandlerOpts<TJobData>) => Promise<void> {
  return async function deadLetterHandler(opts: DeadLetterHandlerOpts<TJobData>): Promise<void> {
    const env = opts.env ?? process.env;
    const idempotencyKey = config.buildIdempotencyKey(opts.jobData);
    const lastError = opts.error.message;
    const sharedLoggerFields = {
      job_id: opts.jobId,
      idempotency_key: idempotencyKey,
      attempts_made: opts.attemptsMade,
      last_error: lastError,
    };
    const perQueueLoggerFields = config.buildLoggerFields(opts.jobData);
    const sentryExtra = {
      ...config.buildSentryExtra(opts.jobData),
      idempotencyKey,
      jobId: opts.jobId,
    };

    logger.error(config.area, {
      ...sharedLoggerFields,
      ...perQueueLoggerFields,
    });

    // (1) Dead-letter audit_log row. NEVER-THROW defense.
    const target = config.resolveTarget(opts.jobData);
    const payload = config.buildPayload({
      jobData: opts.jobData,
      idempotencyKey,
      jobId: opts.jobId ?? null,
      attemptsMade: opts.attemptsMade,
      lastError,
    });
    try {
      await db.insert(auditLogTable).values({
        actionType: config.actionType,
        actorUserId: target.actorUserId,
        targetType: target.targetType,
        targetId: target.targetId,
        payloadJson: payload,
        auditReason: config.buildAuditReason({
          jobData: opts.jobData,
          attemptsMade: opts.attemptsMade,
          lastError,
        }),
        createdAt: new Date(),
      });
    } catch (auditErr) {
      Sentry.captureException(auditErr, {
        tags: { area: `${config.area}.audit_failed` },
        extra: sentryExtra,
      });
      logger.error(`${config.area}.audit_failed`, {
        ...sharedLoggerFields,
        ...perQueueLoggerFields,
        audit_error: auditErr instanceof Error ? auditErr.message : String(auditErr),
      });
    }

    // (2) Admin notification email. Recursive-failure guard.
    const adminAddress = env.RESEND_ADMIN_NOTIFICATION_ADDRESS ?? env.RESEND_FROM_ADDRESS ?? null;
    if (!adminAddress) {
      Sentry.addBreadcrumb({
        category: config.sentryCategory,
        level: 'fatal',
        message: `${config.area} idempotencyKey=${idempotencyKey} — admin notification email SKIPPED (no recipient configured)`,
        data: { ...sentryExtra },
      });
      logger.warn(`${config.area}.admin_notify_skipped`, {
        reason: 'no RESEND_ADMIN_NOTIFICATION_ADDRESS / RESEND_FROM_ADDRESS',
        ...perQueueLoggerFields,
      });
    } else {
      try {
        const emailResult = await sendEmail(
          {
            to: adminAddress,
            subject: config.buildEmailSubject(opts.jobData),
            text: config.buildEmailBody({
              jobData: opts.jobData,
              idempotencyKey,
              jobId: opts.jobId ?? null,
              attemptsMade: opts.attemptsMade,
              lastError,
            }),
            tags: config.buildEmailTags(opts.jobData, idempotencyKey),
          },
          env
        );
        if (!emailResult.ok) {
          logger.error(`${config.area}.admin_notify_failed`, {
            ...sharedLoggerFields,
            ...perQueueLoggerFields,
            kind: emailResult.kind,
            reason: emailResult.kind === 'misconfigured' ? emailResult.reason : 'send-failed',
          });
          Sentry.captureException(
            new Error(`${config.area} admin email send failed: ${emailResult.kind}`),
            {
              tags: { area: `${config.area}.admin_notify_failed` },
              extra: { ...sentryExtra, emailKind: emailResult.kind },
            }
          );
        }
      } catch (emailErr) {
        Sentry.captureException(emailErr, {
          tags: { area: `${config.area}.admin_notify_threw` },
          extra: sentryExtra,
        });
        logger.error(`${config.area}.admin_notify_threw`, {
          ...sharedLoggerFields,
          ...perQueueLoggerFields,
          error: emailErr instanceof Error ? emailErr.message : String(emailErr),
        });
      }
    }

    // (3) Sentry FATAL breadcrumb + captureException.
    Sentry.addBreadcrumb({
      category: config.sentryCategory,
      level: 'fatal',
      message: `${config.area} idempotencyKey=${idempotencyKey} attemptsMade=${opts.attemptsMade} lastError=${lastError}`,
      data: { ...sentryExtra, attemptsMade: opts.attemptsMade },
    });
    Sentry.captureException(opts.error, {
      tags: { area: config.area },
      extra: { ...sentryExtra, attemptsMade: opts.attemptsMade },
    });
  };
}
