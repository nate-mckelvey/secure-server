/**
 * apps/scheduler/jobs/daily-health-rollup.ts
 *
 * Cron handler for `daily-health-rollup` (daily 06:15 ET).
 * Pattern A (cron) per docs/orchestration-patterns.md.
 *
 * Activated at: P15-89 (Phase 1.5).
 *
 * Aggregates yesterday's health signals:
 *   - Cost spend (R7 — LIVE): the founder cost digest. Real daily
 *     `agent_invocations` spend (post-migration-0002 rows carry DevJock's
 *     billing-ledger cost verbatim), rolled up for the previous full ET day
 *     — total / by-agent top 5 / real-vs-estimate usage_source split /
 *     error count / trailing-7-day daily average — and emailed once per day
 *     to the founder(s) (users role='founder', not soft-deleted,
 *     daily_guidance_enabled=1). Anomaly ticks (yesterday ≥ 3× trailing
 *     average AND ≥ $0.50) get an "[ANOMALY] " subject prefix. When the
 *     email substrate is dormant/unconfigured the digest skips cleanly
 *     (log + audit outcome, no throw). See `founder-cost-digest.ts` for the
 *     full contract (dedup, deps injection, payload hygiene).
 *   - Service orders moved through state machine (still pending P15-63)
 *   - Cron failures (count by job name) (pending)
 *   - Sentry error rate (pending)
 *   - Stale brand_os_quality_reports (pending)
 *
 * S134 — wired to write one `cron.daily_health_rollup.completed` audit_log
 * row per tick (carry-NEW-S133-cron-completion-rows-parity closure). See the
 * sibling `outbound-outreach-batch.ts` header for the payload-shape contract.
 * R7 extends that payload with a `costDigest` summary block (counts + outcome
 * enum only — never recipient emails; error text scrubbed).
 *
 * The digest never throws, so the completion audit row is written on every
 * tick regardless of digest outcome.
 */

import { adminScopedQuery, logger } from '@client/shared';
import { auditLog as auditLogTable, db } from '@client/db';

import { runFounderCostDigest, type FounderCostDigestRunResult } from './founder-cost-digest';
import {
  runCronFailureStreakWatchdog,
  type FailureStreakWatchdogSummary,
} from './cron-failure-streak-watchdog';

export async function runDailyHealthRollup(): Promise<void> {
  const triggerTimestampMs = Date.now();

  logger.info('daily_health_rollup.start', {
    note: 'Cost-spend dimension live (R7 founder cost digest). Remaining dimensions need P15-63, P2-138a.',
  });

  // R7 — founder cost digest. Contractually never throws; every failure path
  // degrades to a discriminated emailOutcome recorded on the completion row.
  const digestResult = await runFounderCostDigest();

  // The "cron failures" dimension, first real slice. Never throws; it
  // alerts internally.
  const failureStreakWatchdog = await runCronFailureStreakWatchdog();

  // TODO P15-89+ (remaining dimensions):
  //   - service_order state-machine movement (needs P15-63)
  //   - Sentry error rate / stale brand_os_quality_reports (needs P2-138a
  //     admin chat surface)

  await writeCronCompletedAuditRow({
    triggerTimestampMs,
    digestResult,
    failureStreakWatchdog,
  });
}

async function writeCronCompletedAuditRow(opts: {
  triggerTimestampMs: number;
  digestResult: FounderCostDigestRunResult;
  failureStreakWatchdog: FailureStreakWatchdogSummary;
}): Promise<void> {
  const durationMs = Date.now() - opts.triggerTimestampMs;
  await adminScopedQuery('cron.daily_health_rollup.completed.audit_write', async () =>
    db.insert(auditLogTable).values({
      actionType: 'cron.daily_health_rollup.completed',
      actorUserId: null,
      targetType: 'system',
      targetId: null,
      payloadJson: {
        triggerTimestampMs: opts.triggerTimestampMs,
        durationMs,
        note: 'completed_with_cost_digest',
        phase: '1.5',
        itemRef: 'P15-89+R7',
        costDigest: {
          digestDate: opts.digestResult.digestDate,
          emailOutcome: opts.digestResult.emailOutcome,
          recipientCount: opts.digestResult.recipientCount,
          totalCostUsd: opts.digestResult.totalCostUsd,
          invocationCount: opts.digestResult.invocationCount,
          errorCount: opts.digestResult.errorCount,
          anomaly: opts.digestResult.anomaly,
          errorDetail: opts.digestResult.errorDetail,
        },
        // Watchdog summaries (names, counts, ISO stamps only; no PII).
        failureStreakWatchdog: opts.failureStreakWatchdog,
      },
      auditReason:
        `Daily-health-rollup cron tick completed at ${new Date(opts.triggerTimestampMs).toISOString()} ` +
        `(costDigest=${opts.digestResult.emailOutcome} durationMs=${durationMs}; ` +
        `failureStreak=${opts.failureStreakWatchdog.outcome} failing=${opts.failureStreakWatchdog.findings.length})`,
      createdAt: new Date(opts.triggerTimestampMs),
    })
  );
}
