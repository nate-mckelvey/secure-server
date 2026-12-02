/**
 * apps/web/lib/admin/load-scheduler-cron-state.ts
 *
 * S133 — Server-side loader for the /admin/scheduler-crons admin observability
 * surface (14th admin observability surface; SECOND data point for the S131
 * LIVE-STATE-OBSERVABILITY-SURFACE pattern element — promotes N=1 → N=2).
 *
 * Substrate is config (schedule expressions from @client/shared) + history
 * (audit_log rows written by handlers per tick). Distinct from the S131 sibling
 * which reads pure Redis state — but the pattern elements adapt cleanly:
 *
 *   (1) Auto-refresh meta tag (60s here; cron ticks fire on minute boundaries
 *       so 30s would be overkill) — codified in the page, not this loader.
 *   (2) Per-source 2s timeout + (3) per-source unreachable fallback marker —
 *       inherited verbatim via per-cron try/catch on the audit_log read.
 *   (4) failedReason / payload truncation hygiene (KEY-MATERIAL-LOGGING-STYLE
 *       defense codified S106 + reinforced S130 + S131 + S132) — payload_json
 *       display is truncated to 200 chars + a (truncated) marker.
 *   (5) Per-request fresh connection becomes adminScopedQuery wrapper
 *       (already per-request by Next.js Server Component semantics) — N/A as
 *       a separate plumbing element here.
 *
 * Every registered cron writes a `cron.<name>.completed` audit row. A cron
 * registered without an audit action type gets
 * `{ audit: { kind: 'no_audit_log_wired' } }` so the page can render a hint
 * pointing to pm2 logs.
 *
 * Pure observability surface — ZERO Server Actions. Per Q2 sign-off at S133:
 * trigger-now mutation surface deferred to S134+ if ops pain surfaces that
 * the read-only view doesn't address.
 *
 * @see apps/web/app/admin/scheduler-crons/page.tsx (consumer)
 * @see packages/shared/src/scheduled-cron-jobs.ts (metadata registry)
 * @see apps/web/app/admin/queues/_components/live-queues.tsx (S131 sibling pattern)
 */

import { parseExpression } from 'cron-parser';

import { db, auditLog, desc, like, listCronOverrides, type AuditLog } from '@client/db';
import {
  adminScopedQuery,
  logger,
  resolveEffectiveCrons,
  SCHEDULED_CRON_JOBS,
  type CronOverrideInput,
  type ScheduledCronJobMeta,
} from '@client/shared';

/**
 * Per-cron timeout in ms. Mirrors the S131 PER_QUEUE_TIMEOUT_MS naming +
 * value. A timed-out read returns the per-cron `unreachable` marker rather
 * than blocking the whole page.
 */
export const PER_CRON_TIMEOUT_MS = 2_000;

/**
 * Mini-feed size — last N audit_log rows shown in the per-cron <details>
 * panel. Kept small so the page loads quickly + admins drilling deeper
 * inspect /admin/audit-log directly.
 */
export const MINI_FEED_SIZE = 5;

/**
 * Max chars retained from per-row payload_json display. KEY-MATERIAL-LOGGING-
 * STYLE defense (S106 + S130 + S131 + S132): cron handlers may serialize
 * input payloads, and any future writer could accidentally include secrets.
 * Defensive truncation at the display layer is the minimum-viable hygiene.
 */
export const PAYLOAD_DISPLAY_TRUNCATE_CHARS = 200;

/**
 * Health classification thresholds. A cron is considered STALE when its
 * most-recent audit row's createdAt is older than DEGRADED_PERIOD_MULTIPLIER
 * times the cron's expected period (computed by stepping the cron expression
 * twice). 2x means "we missed at least one full tick worth of activity" —
 * the conservative canary point.
 */
export const DEGRADED_PERIOD_MULTIPLIER = 2;

export type SchedulerCronOutcome = 'ok' | 'failed' | 'unknown';

export type SchedulerCronHealth =
  | 'paused'
  | 'ok'
  | 'stale'
  | 'failed'
  | 'no_audit_wired'
  | 'never_run'
  | 'unreachable';

export interface SchedulerCronAuditEntry {
  id: number;
  actionType: string;
  createdAt: Date;
  /** Outcome derived from the action_type suffix (.completed → ok, .failed → failed). */
  outcome: SchedulerCronOutcome;
  /**
   * Display-truncated payload_json (≤ PAYLOAD_DISPLAY_TRUNCATE_CHARS + the
   * truncation marker). NEVER pass raw payload_json to the page.
   */
  payloadPreview: string;
}

export type SchedulerCronAuditState =
  | { kind: 'no_audit_log_wired' }
  | { kind: 'never_run'; lastReadAt: Date }
  | {
      kind: 'has_history';
      lastReadAt: Date;
      lastRow: SchedulerCronAuditEntry;
      miniFeed: SchedulerCronAuditEntry[];
    }
  | { kind: 'unreachable'; error: string };

export interface SchedulerCronRow {
  /** The EFFECTIVE meta: schedule / timezone include any runtime override. */
  meta: ScheduledCronJobMeta;
  /** False when a builder paused it (scheduled_cron_overrides.enabled). */
  enabled: boolean;
  /** The runtime override, when one exists (null = running on the code values). */
  override: CronOverrideInput | null;
  /** The code-defined schedule, for display next to an override. */
  codeSchedule: string;
  /** Next firing time (UTC) computed from the cron expression. `null` on parse failure. */
  nextTickUtc: Date | null;
  /** Approx period between consecutive ticks (ms). `null` when nextTick parse failed. */
  expectedPeriodMs: number | null;
  audit: SchedulerCronAuditState;
  health: SchedulerCronHealth;
}

export interface SchedulerCronState {
  rows: SchedulerCronRow[];
  lastReadAt: Date;
}

export interface LoadSchedulerCronStateOpts {
  /** Override the cron list (default: SCHEDULED_CRON_JOBS). */
  cronJobs?: readonly ScheduledCronJobMeta[];
  /** Override the runtime overrides (tests); default reads scheduled_cron_overrides. */
  overrides?: readonly CronOverrideInput[];
  /** Override the per-cron audit_log read timeout (for tests). */
  timeoutPerCronMs?: number;
  /** Override the mini-feed size (for tests). */
  miniFeedSize?: number;
  /** Override "now" for deterministic nextTick computation (tests + UI freshness). */
  now?: Date;
}

// ---------------------------------------------------------------------------
// Pure exports — direct unit tested
// ---------------------------------------------------------------------------

/**
 * Compute the next firing time for a cron expression in the given timezone.
 * Returns `null` on parse failure (defensive — page renders "schedule
 * unparseable" instead of crashing).
 */
export function nextTickFromCron(opts: {
  expression: string;
  timezone: string;
  now: Date;
}): Date | null {
  try {
    const interval = parseExpression(opts.expression, {
      tz: opts.timezone,
      currentDate: opts.now,
    });
    return interval.next().toDate();
  } catch {
    return null;
  }
}

/**
 * Approximate the cron's period (ms) by stepping the expression twice from
 * `now` and subtracting. Good enough for "is this stale" classification on
 * regular cron expressions; irregular schedules (e.g. `'0 9 1 * *'` monthly)
 * give the longest gap, which is the correct conservative answer.
 *
 * Returns `null` on parse failure.
 */
export function periodMsFromCron(opts: {
  expression: string;
  timezone: string;
  now: Date;
}): number | null {
  try {
    const interval = parseExpression(opts.expression, {
      tz: opts.timezone,
      currentDate: opts.now,
    });
    const first = interval.next().toDate();
    const second = interval.next().toDate();
    return second.getTime() - first.getTime();
  } catch {
    return null;
  }
}

/**
 * Derive the LIKE prefix used to query audit_log for ANY row written by the
 * cron's handler. Returns `null` when no canonical action_type is registered
 * for this cron. The prefix is the canonical action_type with the trailing
 * `.<verb>` segment stripped — e.g.
 * `'cron.cleanup_tokens.completed'` → `'cron.cleanup_tokens'`. Future
 * verbs (`.failed`, `.skipped`) are auto-discovered without metadata churn.
 */
export function auditActionTypePrefixOf(meta: ScheduledCronJobMeta): string | null {
  if (meta.auditActionType === null) return null;
  const lastDot = meta.auditActionType.lastIndexOf('.');
  if (lastDot <= 0) return null;
  return meta.auditActionType.slice(0, lastDot);
}

/**
 * Derive the outcome enum from an audit_log row's action_type suffix.
 *
 *   `.completed`           → 'ok'
 *   `.failed`              → 'failed'
 *   anything else          → 'unknown'
 */
export function deriveOutcomeFromActionType(actionType: string): SchedulerCronOutcome {
  const lastDot = actionType.lastIndexOf('.');
  if (lastDot < 0 || lastDot === actionType.length - 1) return 'unknown';
  const suffix = actionType.slice(lastDot + 1);
  if (suffix === 'completed') return 'ok';
  if (suffix === 'failed') return 'failed';
  return 'unknown';
}

/**
 * Display-side payload preview. `payload_json` from MySQL JSON columns may
 * arrive parsed (object) or stringified — handle both. Truncated to
 * PAYLOAD_DISPLAY_TRUNCATE_CHARS + a `(truncated)` suffix marker.
 */
export function buildPayloadPreview(payloadJson: unknown): string {
  if (payloadJson === null || payloadJson === undefined) return '';
  let serialized: string;
  if (typeof payloadJson === 'string') {
    serialized = payloadJson;
  } else {
    try {
      serialized = JSON.stringify(payloadJson);
    } catch {
      return '';
    }
  }
  if (serialized.length <= PAYLOAD_DISPLAY_TRUNCATE_CHARS) return serialized;
  return `${serialized.slice(0, PAYLOAD_DISPLAY_TRUNCATE_CHARS)}… (truncated)`;
}

/**
 * Classify cron health for the page-side badge. Pure function over the
 * loader-derived row shape so the page logic stays declarative.
 */
export function classifyHealth(opts: {
  audit: SchedulerCronAuditState;
  expectedPeriodMs: number | null;
  now: Date;
}): SchedulerCronHealth {
  if (opts.audit.kind === 'no_audit_log_wired') return 'no_audit_wired';
  if (opts.audit.kind === 'unreachable') return 'unreachable';
  if (opts.audit.kind === 'never_run') return 'never_run';
  // has_history
  if (opts.audit.lastRow.outcome === 'failed') return 'failed';
  if (opts.expectedPeriodMs !== null) {
    const ageMs = opts.now.getTime() - opts.audit.lastRow.createdAt.getTime();
    if (ageMs > opts.expectedPeriodMs * DEGRADED_PERIOD_MULTIPLIER) return 'stale';
  }
  return 'ok';
}

// ---------------------------------------------------------------------------
// Internal — per-cron read
// ---------------------------------------------------------------------------

/**
 * Wrap a promise with a per-cron timeout. Resolves with the result on success
 * or an `{ kind: 'timeout' | 'error', message }` marker on failure. Never
 * throws. Mirrors the S131 withQueueTimeout shape.
 */
async function withCronTimeout<T>(
  p: Promise<T>,
  timeoutMs: number
): Promise<{ kind: 'ok'; value: T } | { kind: 'timeout' | 'error'; message: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutP = new Promise<{ kind: 'timeout'; message: string }>((resolve) => {
      timer = setTimeout(
        () => resolve({ kind: 'timeout', message: `read timed out after ${timeoutMs}ms` }),
        timeoutMs
      );
    });
    const winner = await Promise.race([
      p.then<{ kind: 'ok'; value: T }>((value) => ({ kind: 'ok', value })),
      timeoutP,
    ]);
    return winner;
  } catch (err) {
    return {
      kind: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function truncateMessage(s: string): string {
  if (s.length <= PAYLOAD_DISPLAY_TRUNCATE_CHARS) return s;
  return `${s.slice(0, PAYLOAD_DISPLAY_TRUNCATE_CHARS)}… (truncated)`;
}

function hydrateAuditEntry(row: AuditLog): SchedulerCronAuditEntry {
  return {
    id: Number(row.id),
    actionType: row.actionType,
    createdAt: row.createdAt,
    outcome: deriveOutcomeFromActionType(row.actionType),
    payloadPreview: buildPayloadPreview(row.payloadJson),
  };
}

async function readOneCronAudit(opts: {
  meta: ScheduledCronJobMeta;
  prefix: string;
  miniFeedSize: number;
  timeoutMs: number;
  now: Date;
}): Promise<SchedulerCronAuditState> {
  const lastReadAt = opts.now;
  const result = await withCronTimeout(
    adminScopedQuery(`admin.scheduler_crons.audit_history.${opts.meta.name}`, async () =>
      db
        .select()
        .from(auditLog)
        // Auto-discover any future verb (.completed, .failed, .skipped) — see
        // `auditActionTypePrefixOf` JSDoc. The createdAt DESC + id DESC sort
        // tie-break protects against clock skew on adjacent inserts.
        .where(like(auditLog.actionType, `${opts.prefix}.%`))
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(opts.miniFeedSize)
    ),
    opts.timeoutMs
  );

  if (result.kind !== 'ok') {
    return { kind: 'unreachable', error: truncateMessage(result.message) };
  }

  const rows = result.value;
  if (rows.length === 0) {
    return { kind: 'never_run', lastReadAt };
  }

  const entries = rows.map(hydrateAuditEntry);
  return {
    kind: 'has_history',
    lastReadAt,
    lastRow: entries[0]!,
    miniFeed: entries,
  };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function loadSchedulerCronState(
  opts: LoadSchedulerCronStateOpts = {}
): Promise<SchedulerCronState> {
  const now = opts.now ?? new Date();
  const cronJobs = opts.cronJobs ?? SCHEDULED_CRON_JOBS;
  const timeoutPerCronMs = opts.timeoutPerCronMs ?? PER_CRON_TIMEOUT_MS;
  const miniFeedSize = opts.miniFeedSize ?? MINI_FEED_SIZE;

  let overrides = opts.overrides;
  if (!overrides) {
    try {
      overrides = await listCronOverrides();
    } catch (err) {
      // Show the code schedules rather than fail the page.
      logger.warn('admin.scheduler_crons.overrides_unreadable', {
        error: err instanceof Error ? err.message : String(err),
      });
      overrides = [];
    }
  }
  const effective = resolveEffectiveCrons(cronJobs, overrides);

  const rows = await Promise.all(
    effective.map(async ({ meta, enabled, override, codeSchedule }): Promise<SchedulerCronRow> => {
      const nextTickUtc = nextTickFromCron({
        expression: meta.schedule,
        timezone: meta.timezone,
        now,
      });
      const expectedPeriodMs = periodMsFromCron({
        expression: meta.schedule,
        timezone: meta.timezone,
        now,
      });

      const prefix = auditActionTypePrefixOf(meta);
      const audit: SchedulerCronAuditState =
        prefix === null
          ? { kind: 'no_audit_log_wired' }
          : await readOneCronAudit({
              meta,
              prefix,
              miniFeedSize,
              timeoutMs: timeoutPerCronMs,
              now,
            });

      const health = enabled ? classifyHealth({ audit, expectedPeriodMs, now }) : 'paused';

      return {
        meta,
        enabled,
        override,
        codeSchedule,
        nextTickUtc: enabled ? nextTickUtc : null,
        expectedPeriodMs,
        audit,
        health,
      };
    })
  );

  return { rows, lastReadAt: now };
}
