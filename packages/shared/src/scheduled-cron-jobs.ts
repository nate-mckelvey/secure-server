/**
 * packages/shared/src/scheduled-cron-jobs.ts
 *
 * Metadata-only registry of every scheduler-cron job. Single source of
 * truth for the node-cron schedule expressions + their canonical audit_log
 * action_type. Decouples the metadata from the per-job handler imports so
 * consumers that only need the metadata (e.g. the /admin/scheduler-crons
 * observability surface) do not transitively pull `node-cron` + every
 * handler's deps.
 *
 * The scheduler (apps/scheduler/crons.ts) is the AUTHORITATIVE consumer: it
 * imports SCHEDULED_CRON_JOBS, maps `name` → handler at boot, and registers
 * each `cron.schedule(spec.schedule, ...)` with the TZ pinned to
 * America/New_York. The admin surface is a read-only consumer.
 *
 * Adding / editing a cron MUST update this file in lockstep with
 * `packages/scheduler-jobs/src/dispatch.ts` (CRON_HANDLERS). The schedule
 * expression here is the source-of-truth value; the scheduler-side validates
 * each at boot via `cron.validate(spec.schedule)`.
 *
 * `auditActionType` is the canonical `cron.<verb>.completed` action_type
 * that the handler writes ONE row of per successful tick.
 */

/**
 * Per-cron blast radius for the admin trigger-now Server Action.
 * Drives the type-to-confirm guardrail at the admin UI:
 *
 *   - 'none' — no external side-effects (stub-completion handlers).
 *     Plain confirm button.
 *   - 'low'  — DB-side effects only (DELETE / BullMQ enqueue), no external
 *     comms. Plain confirm button.
 *   - 'high' — sends real customer emails OR triggers other unrecoverable
 *     external side-effects. Gated by type-to-confirm input ("type CRON
 *     NAME to confirm"; case-insensitive trim()-normalized comparison on
 *     both sides).
 *
 * Adding a cron: classify explicitly at registry time. Future stub-to-real
 * transitions MUST re-classify here (PR review forces the decision).
 */
export type CronTriggerNowBlastRadius = 'none' | 'low' | 'high';

export interface ScheduledCronJobMeta {
  /** Slug as registered in node-cron + used in log lines. */
  name: string;
  /** node-cron 5-field expression (minute hour day-of-month month day-of-week). */
  schedule: string;
  /** IANA timezone the schedule is interpreted in. */
  timezone: string;
  /** Lifecycle phase the cron activates in. */
  phase: '1.5' | '2' | '3';
  /** Build-plan item ref. */
  itemRef: string;
  /**
   * Canonical audit_log.action_type the handler writes per successful tick.
   * `null` when the handler only emits log lines + no completion audit row.
   * Drives the admin scheduler-crons surface's last-run + mini-feed loader.
   */
  auditActionType: string | null;
  /**
   * Admin trigger-now blast-radius classification. Drives the type-
   * to-confirm guardrail at the admin /admin/scheduler-crons trigger surface.
   */
  triggerNowBlastRadius: CronTriggerNowBlastRadius;
  /** Human-readable summary for admin UI tooltip / row description. */
  description: string;
}

/**
 * Canonical registry. Order mirrors apps/scheduler/crons.ts schedule array.
 * Treat as readonly at runtime — consumers MUST NOT mutate.
 */
export const SCHEDULED_CRON_JOBS: readonly ScheduledCronJobMeta[] = [
  {
    name: 'daily-health-rollup',
    schedule: '15 6 * * *',
    timezone: 'America/New_York',
    phase: '1.5',
    itemRef: 'P15-89',
    auditActionType: 'cron.daily_health_rollup.completed',
    // R7 stub-to-real re-classification: the tick now sends the founder cost
    // digest email (outbound comms ⇒ 'high' per the taxonomy above, even
    // though recipients are internal founders). Same-day re-triggers are
    // dedup-guarded (audit-row check + Resend idempotency key), so a
    // confirmed trigger-now cannot double-send.
    triggerNowBlastRadius: 'high',
    description:
      'Daily ops health rollup — 06:15 ET daily. R7: computes the founder ' +
      'cost digest (previous full ET day of agent_invocations spend — total, ' +
      'top-5 agents, real-vs-estimate usage_source split, error count, ' +
      'trailing-7-day average; >=3x average AND >=$0.50 flags [ANOMALY]) and ' +
      "emails it once per day to users with role='founder' (opt-out = the " +
      'daily-guidance toggle). Skips cleanly when email is unconfigured. ' +
      'Writes one completion audit row per tick with the digest outcome.',
  },
  {
    name: 'cleanup-tokens',
    schedule: '30 2 * * *',
    timezone: 'America/New_York',
    phase: '2',
    itemRef: 'P15-65f',
    auditActionType: 'cron.cleanup_tokens.completed',
    triggerNowBlastRadius: 'low',
    description:
      'Daily cleanup of expired/stale tokens — 02:30 ET daily. Dispatcher-only; ' +
      'enqueues ONE BullMQ job onto `cleanup-tokens` queue. Writes one ' +
      '`cron.cleanup_tokens.completed` audit row per successful tick (no row on ' +
      'enqueue failure; cron.error path covers that). Per-effect audit rows live ' +
      'under `orchestrator.cleanup_tokens.*` action_types.',
  },
  {
    name: 'daily-audit-log-redaction',
    schedule: '0 4 * * *',
    timezone: 'America/New_York',
    phase: '2',
    itemRef: 'P2-144',
    auditActionType: 'cron.daily_audit_log_redaction.completed',
    triggerNowBlastRadius: 'low',
    description:
      'Redacts PII inside audit_log rows that have crossed the 30-day window ' +
      '— 04:00 ET daily (offset from 02:30 cleanup-tokens to spread DB load). ' +
      "Looks up each row's action_type in AUDIT_LOG_REDACTION_RULES, applies " +
      'per-key redaction of payload_json + optional replace of audit_reason, ' +
      'sets redacted_at=NOW. UPDATEs gated by id-and-IS-NULL guard for ' +
      'idempotency + race-safety vs admin retrigger. Batch limit 500/tick; ' +
      'rule-missing action_types fire a one-time warning audit row per tick + ' +
      'skip the row (next tick after a registry update will pick it up). ' +
      'Soft-fails on DB error.',
  },
  {
    name: 'config-drift-check',
    schedule: '0 8 * * 1',
    timezone: 'America/New_York',
    phase: '2',
    itemRef: 'R6',
    auditActionType: 'cron.config_drift_check.completed',
    triggerNowBlastRadius: 'low',
    description:
      'Weekly DevJock agent config-drift tripwire — Mon 08:00 ET. DORMANT by ' +
      'default (ENABLE_CONFIG_DRIFT_CHECK=1 arms it). Compares each pinned ' +
      'agent in client.config.json devjock.expectedAgents against the LIVE ' +
      'DevJock config (read_agent_blueprint + read_single_prompt on the chat bearer) ' +
      'and on drift (model_mismatch, tool_detached/added, prompt_detached, ' +
      'prompt_marker_missing) sends ONE internal alert email + ONE Sentry ' +
      'capture + ONE cron.config_drift_check.drift_detected audit row. ' +
      'All-green ticks write one completed row, no email. Unreadable agents ' +
      'and unpinned active agents are audit/log visibility only — never ' +
      'alerted. Blast low: internal alert email only, no customer comms.',
  },
];

/** Lookup by name. Returns null for unknown names. */
export function findScheduledCronJob(name: string): ScheduledCronJobMeta | null {
  return SCHEDULED_CRON_JOBS.find((j) => j.name === name) ?? null;
}
