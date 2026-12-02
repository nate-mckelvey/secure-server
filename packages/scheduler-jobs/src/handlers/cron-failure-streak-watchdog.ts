/**
 * packages/scheduler-jobs/src/handlers/cron-failure-streak-watchdog.ts
 *
 * CRON FAILURE-STREAK WATCHDOG — catches "the job runs on time and fails every
 * single time", which is invisible to presence-based cron monitoring.
 *
 * Incident that motivated it: a nightly import cron failed its FIRST
 * unattended tick and every tick after — 15/15 consecutive failures — while
 * the page it fed served 17-day-old data. Two separate mechanisms each
 * independently failed to surface it:
 *
 *   1. Presence-based tick monitoring asks "did a `cron.<slug>.%` audit row
 *      appear since the last elapsed slot?" A `.failed` row IS such a row. So
 *      a perfectly-punctual, always-failing cron reads as ALL CLEAR.
 *   2. The handler's own fail-loud alert is idempotency-keyed `<kind>:<ET day>`
 *      — exactly one email per kind per day, by design, so a double-fire never
 *      double-pages. Unintended consequence: day 15's email is BYTE-IDENTICAL
 *      to day 1's. No streak count, no escalation, nothing anywhere saying
 *      "this has been broken for two weeks". Fifteen alerts were delivered
 *      (`emailOk: true` on every audit row) and correctly tuned out as one
 *      recurring nag.
 *
 * The alert channel worked and the monitoring worked. What was missing was
 * anything noticing that a FAILURE had become a CONDITION. This is that. It
 * reads outcome verbs rather than mere presence, and escalates on the streak —
 * the subject line itself changes as the streak grows, which is the specific
 * property that defeats alert fatigue.
 *
 * Generic over the cron registry: every job with an `auditActionType` is
 * checked, so it covers crons that do not exist yet.
 *
 * Dormant crons need no special-casing: a dormant handler returns before
 * writing any `.failed` row, so it cannot accumulate a streak.
 *
 * Runs INSIDE daily-health-rollup. Safety contract (matching the other
 * handlers here): NEVER throws; per-job try/catch; one bounded
 * ORDER-BY-id-DESC read per job; kill switch ENABLE_CRON_FAILURE_STREAK_WATCHDOG
 * (opt-out — on by default, explicit falsy disables). No secrets, no PII:
 * names, counts and ISO timestamps only.
 */

import {
  adminScopedQuery,
  captureExceptionToSentry,
  logger,
  sendEmail,
  SCHEDULED_CRON_JOBS,
  type ScheduledCronJobMeta,
  type SendEmailOptions,
  type SendEmailResult,
} from '@client/shared';
import { auditLog as auditLogTable, db, desc, like } from '@client/db';

/**
 * Consecutive failures before we alert at all. Two is noise (a transient
 * upstream blip that self-heals overnight is common and not actionable); three
 * consecutive daily failures is a condition. Tuned against the incident: this
 * would have paged on 2026-08-02, 12 days before a human noticed.
 */
export const FAILURE_STREAK_ALERT_THRESHOLD = 3;

/** At or above this, the alert is worded as an outage rather than a warning. */
export const FAILURE_STREAK_PAGE_THRESHOLD = 7;

/**
 * How many recent audit rows to scan per job. Must comfortably exceed the
 * alert threshold in ROWS, not runs — a single tick can write several rows,
 * and neutral verbs are skipped without breaking the streak. 40 covers ~2
 * weeks of a daily cron's traffic; a streak that fills the whole window is
 * reported as `truncated` (an UNDERCOUNT, never an overcount, so the alert can
 * only understate the severity).
 */
export const FAILURE_STREAK_PROBE_LIMIT = 40;

/** Operator kill switch — opt-out (default ON). */
export const FAILURE_STREAK_ENABLE_ENV = 'ENABLE_CRON_FAILURE_STREAK_WATCHDOG';

export type CronOutcomeClass = 'failure' | 'ok' | 'neutral';

export interface FailureStreakFinding {
  cronName: string;
  auditPrefix: string;
  /** Consecutive failing runs with no success since. At least the threshold. */
  consecutiveFailures: number;
  /** Oldest failure IN THE STREAK (i.e. when the breakage started). */
  streakStartedIso: string;
  /** Newest failure — how recently it was still failing. */
  lastFailureIso: string;
  /** Last success before the streak; `null` if none inside the probe window. */
  lastOkIso: string | null;
  /** True when the streak filled the probe window ⇒ the count is a floor. */
  truncated: boolean;
  severity: 'warn' | 'outage';
}

export interface FailureStreakWatchdogSummary {
  outcome: 'ran' | 'disabled' | 'watchdog_error';
  checkedCount: number;
  findings: FailureStreakFinding[];
  /** Jobs whose DB probe failed — the watchdog itself never throws. */
  checkErrors: string[];
}

export interface CronAuditOutcomeRow {
  actionType: string;
  createdAt: Date;
}

// ── Pure helpers (unit-tested directly) ──────────────────────────────────────

/**
 * Opt-out flag semantics: ON unless explicitly falsy. Local rather than shared
 * because this repo has no central cron-enablement primitive — the handlers
 * each own their gate.
 */
export function isFailureStreakWatchdogEnabled(env: Record<string, string | undefined>): boolean {
  const raw = env[FAILURE_STREAK_ENABLE_ENV]?.trim().toLowerCase() ?? '';
  return !['0', 'false', 'no', 'off'].includes(raw);
}

/**
 * The `cron.<slug>` prefix every scheduler-side trace of this job lands under
 * — the canonical action type minus its trailing `.<verb>` segment. `null`
 * when no audit action type is registered.
 */
export function cronAuditPrefixOf(meta: ScheduledCronJobMeta): string | null {
  if (meta.auditActionType === null) return null;
  const lastDot = meta.auditActionType.lastIndexOf('.');
  if (lastDot <= 0) return null;
  return meta.auditActionType.slice(0, lastDot);
}

/**
 * Classify one audit row's trailing verb.
 *
 * `.failed` (and any `.failed.*` refinement) is a failure. `.completed` and
 * `.completed_with_errors` both mean the handler RAN and reached its own
 * finish — a partial success still proves the job is not systemically broken,
 * so it breaks the streak. Everything else (`.disabled`, `.skipped.*`, future
 * verbs) is neutral: it neither counts as a failure nor clears one, because a
 * skipped tick tells you nothing about health either way.
 *
 * Unknown verbs are neutral BY DESIGN — a new verb must never silently
 * manufacture a false outage.
 */
export function classifyCronAuditVerb(actionType: string, auditPrefix: string): CronOutcomeClass {
  if (!actionType.startsWith(`${auditPrefix}.`)) return 'neutral';
  const verb = actionType.slice(auditPrefix.length + 1);
  if (verb === 'failed' || verb.startsWith('failed.')) return 'failure';
  if (verb === 'completed' || verb === 'completed_with_errors') return 'ok';
  return 'neutral';
}

export interface FailureStreak {
  consecutiveFailures: number;
  streakStartedAt: Date | null;
  lastFailureAt: Date | null;
  lastOkAt: Date | null;
  truncated: boolean;
}

/**
 * Walk newest→oldest and count failures until the first success.
 *
 * `rows` MUST be ordered newest-first. `truncated` is true when we ran out of
 * rows mid-streak without ever seeing a success — the real streak may be
 * longer, so callers must present the count as a lower bound.
 */
export function computeFailureStreak(
  rows: readonly CronAuditOutcomeRow[],
  auditPrefix: string,
  probeLimit: number = FAILURE_STREAK_PROBE_LIMIT
): FailureStreak {
  let consecutiveFailures = 0;
  let streakStartedAt: Date | null = null;
  let lastFailureAt: Date | null = null;
  let lastOkAt: Date | null = null;
  let sawOk = false;

  for (const row of rows) {
    const cls = classifyCronAuditVerb(row.actionType, auditPrefix);
    if (cls === 'neutral') continue;
    if (cls === 'ok') {
      lastOkAt = row.createdAt;
      sawOk = true;
      break;
    }
    consecutiveFailures += 1;
    if (lastFailureAt === null) lastFailureAt = row.createdAt;
    streakStartedAt = row.createdAt;
  }

  return {
    consecutiveFailures,
    streakStartedAt,
    lastFailureAt,
    lastOkAt,
    truncated: !sawOk && consecutiveFailures > 0 && rows.length >= probeLimit,
  };
}

/** Whole days between two instants, rounded down (for human phrasing only). */
function daysBetween(from: Date, to: Date): number {
  return Math.max(0, Math.floor((to.getTime() - from.getTime()) / 86_400_000));
}

/** Alert recipient — dedicated override, else the internal-alert recipient. */
export function resolveFailureStreakAlertRecipient(
  env: Record<string, string | undefined> = process.env
): string | null {
  const to = env.CRON_FAILURE_STREAK_ALERT_EMAIL ?? env.SECURITY_ALERT_TO_EMAIL;
  return to && to.trim().length > 0 ? to.trim() : null;
}

/**
 * Render the alert. The SUBJECT carries the worst streak count and the word
 * OUTAGE past the page threshold — deliberately, because the whole failure of
 * the original incident was fifteen identical subject lines. A reader must be
 * able to tell day 15 from day 1 without opening the mail.
 */
export function renderFailureStreakAlert(
  findings: readonly FailureStreakFinding[],
  now: Date
): { subject: string; text: string } {
  const worst = findings.reduce(
    (max, f) => (f.consecutiveFailures > max ? f.consecutiveFailures : max),
    0
  );
  const anyOutage = findings.some((f) => f.severity === 'outage');
  const scope = findings.length === 1 ? findings[0]!.cronName : `${findings.length} crons`;
  const subject = anyOutage
    ? `[Client Portal] CRON OUTAGE — ${scope} failing ${worst}+ runs straight`
    : `[Client Portal] cron failing repeatedly — ${scope} (${worst} runs straight)`;

  const lines: string[] = [];
  lines.push('These cron jobs are FIRING ON SCHEDULE but FAILING every time.');
  lines.push('');
  lines.push('Presence-based tick monitoring cannot see this: it checks that a tick left');
  lines.push('an audit row, and a failure row satisfies that. This watchdog reads the');
  lines.push('outcome verb instead.');
  lines.push('');
  for (const f of findings) {
    const dayCount = daysBetween(new Date(f.streakStartedIso), now);
    lines.push(
      `  ${f.severity === 'outage' ? '🔴' : '⚠️ '} ${f.cronName} — ` +
        `${f.truncated ? 'at least ' : ''}${f.consecutiveFailures} consecutive failures`
    );
    lines.push(
      `      broken since ${f.streakStartedIso}` +
        (dayCount > 0 ? ` (~${dayCount} day${dayCount === 1 ? '' : 's'})` : '')
    );
    lines.push(`      last failure  ${f.lastFailureIso}`);
    lines.push(
      f.lastOkIso
        ? `      last success  ${f.lastOkIso}`
        : '      last success  NONE in the probe window — this job may never have succeeded'
    );
    lines.push(`      detail        newest ${f.auditPrefix}.failed audit row payload`);
    lines.push('');
  }
  lines.push('The per-handler alert emails for these are idempotency-keyed per day, so');
  lines.push('they look identical every morning regardless of how long this has run.');
  lines.push('Treat THIS email as the escalation.');
  lines.push('');
  lines.push('Triage:');
  lines.push('  1. Read the failure payload:');
  lines.push('     SELECT created_at, payload_json FROM audit_log WHERE action_type LIKE');
  lines.push("       'cron.<slug>.failed' ORDER BY created_at DESC LIMIT 5;");
  lines.push('  2. Handler-specific runbook in docs/runbooks/.');
  lines.push('  3. Re-run on-box after fixing (same lock + same canonical audit row).');
  return { subject, text: lines.join('\n') };
}

// ── Dependency seam (so the run is unit-testable with no DB/email) ───────────

export interface FailureStreakWatchdogDeps {
  jobs: readonly ScheduledCronJobMeta[];
  env: Record<string, string | undefined>;
  now: () => Date;
  /** Newest-first audit rows under `<prefix>.%`, capped at `limit`. */
  recentOutcomeRows: (prefix: string, limit: number) => Promise<CronAuditOutcomeRow[]>;
  send: (opts: SendEmailOptions) => Promise<SendEmailResult>;
  capture: (error: unknown, tags?: Record<string, string>) => void;
}

async function defaultRecentOutcomeRows(
  prefix: string,
  limit: number
): Promise<CronAuditOutcomeRow[]> {
  const rows = await adminScopedQuery(
    'cron.daily_health_rollup.failure_streak_watchdog.audit_probe',
    async () =>
      db
        .select({
          actionType: auditLogTable.actionType,
          createdAt: auditLogTable.createdAt,
        })
        .from(auditLogTable)
        .where(like(auditLogTable.actionType, `${prefix}.%`))
        // id DESC, not created_at DESC: created_at is written from the
        // handler's trigger timestamp, so a slow handler can land a row with
        // an EARLIER stamp than a later-triggered one. Insert order is the
        // honest sequence, and id is the primary key (no filesort).
        .orderBy(desc(auditLogTable.id))
        .limit(limit)
  );
  return rows.map((r) => ({ actionType: r.actionType, createdAt: r.createdAt }));
}

function defaultDeps(): FailureStreakWatchdogDeps {
  return {
    jobs: SCHEDULED_CRON_JOBS,
    env: process.env,
    now: () => new Date(),
    recentOutcomeRows: defaultRecentOutcomeRows,
    send: sendEmail,
    capture: captureExceptionToSentry,
  };
}

// ── Entry point ──────────────────────────────────────────────────────────────

/**
 * Classify every registry job's recent outcomes and alert (one email + one
 * Sentry capture per run) on any job at or past the streak threshold.
 * Never throws — the caller embeds the summary in its completion audit row.
 */
export async function runCronFailureStreakWatchdog(
  overrides: Partial<FailureStreakWatchdogDeps> = {}
): Promise<FailureStreakWatchdogSummary> {
  const deps: FailureStreakWatchdogDeps = { ...defaultDeps(), ...overrides };
  const summary: FailureStreakWatchdogSummary = {
    outcome: 'ran',
    checkedCount: 0,
    findings: [],
    checkErrors: [],
  };

  try {
    if (!isFailureStreakWatchdogEnabled(deps.env)) {
      logger.info('cron_failure_streak_watchdog.disabled', {
        enableEnvVar: FAILURE_STREAK_ENABLE_ENV,
        note: 'Kill switch engaged — streak watchdog skipped this rollup tick.',
      });
      summary.outcome = 'disabled';
      return summary;
    }

    for (const meta of deps.jobs) {
      try {
        const prefix = cronAuditPrefixOf(meta);
        if (prefix === null) continue; // no audit contract to classify

        summary.checkedCount += 1;
        const rows = await deps.recentOutcomeRows(prefix, FAILURE_STREAK_PROBE_LIMIT);
        const streak = computeFailureStreak(rows, prefix, FAILURE_STREAK_PROBE_LIMIT);
        if (streak.consecutiveFailures < FAILURE_STREAK_ALERT_THRESHOLD) continue;

        const finding: FailureStreakFinding = {
          cronName: meta.name,
          auditPrefix: prefix,
          consecutiveFailures: streak.consecutiveFailures,
          streakStartedIso: (streak.streakStartedAt as Date).toISOString(),
          lastFailureIso: (streak.lastFailureAt as Date).toISOString(),
          lastOkIso: streak.lastOkAt ? streak.lastOkAt.toISOString() : null,
          truncated: streak.truncated,
          severity: streak.consecutiveFailures >= FAILURE_STREAK_PAGE_THRESHOLD ? 'outage' : 'warn',
        };
        summary.findings.push(finding);
        logger.error('cron_failure_streak_watchdog.failing', {
          name: meta.name,
          consecutiveFailures: finding.consecutiveFailures,
          truncated: finding.truncated,
          streakStarted: finding.streakStartedIso,
          lastOk: finding.lastOkIso,
          severity: finding.severity,
        });
      } catch (err) {
        summary.checkErrors.push(meta.name);
        logger.error('cron_failure_streak_watchdog.check_failed', {
          name: meta.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (summary.findings.length > 0) {
      await emitFailureStreakAlert(deps, summary.findings);
    } else {
      logger.info('cron_failure_streak_watchdog.all_clear', {
        checked: summary.checkedCount,
        checkErrors: summary.checkErrors.length,
      });
    }
  } catch (err) {
    // The watchdog must never take down the health rollup.
    summary.outcome = 'watchdog_error';
    logger.error('cron_failure_streak_watchdog.internal_error', {
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
  }

  return summary;
}

/** ONE Sentry capture + ONE alert email per run with findings (not per finding). */
async function emitFailureStreakAlert(
  deps: FailureStreakWatchdogDeps,
  findings: readonly FailureStreakFinding[]
): Promise<void> {
  const now = deps.now();
  const { subject, text } = renderFailureStreakAlert(findings, now);

  try {
    deps.capture(new Error(subject), {
      area: 'cron_failure_streak_watchdog',
      findings: String(findings.length),
      cron_names: findings.map((f) => f.cronName).join(','),
      worst_streak: String(
        findings.reduce((m, f) => (f.consecutiveFailures > m ? f.consecutiveFailures : m), 0)
      ),
    });
  } catch {
    /* capture is already fail-safe; belt-and-suspenders */
  }

  const to = resolveFailureStreakAlertRecipient(deps.env);
  if (!to) {
    logger.warn('cron_failure_streak_watchdog.alert_no_recipient', {
      note: 'CRON_FAILURE_STREAK_ALERT_EMAIL / SECURITY_ALERT_TO_EMAIL both unset — streak alert logged + captured only.',
    });
    return;
  }
  try {
    const result = await deps.send({
      to,
      from: deps.env.SECURITY_ALERT_FROM_EMAIL || undefined,
      subject,
      text,
      // Hour-bucketed so a rollup retrigger cannot double-page. NOT keyed on
      // the streak state: the subject already changes as the streak grows, and
      // a daily re-send of a worsening outage is the intended behavior.
      idempotencyKey: `cron_failure_streak_watchdog:${now.toISOString().slice(0, 13)}`,
    });
    if (!result.ok) {
      logger.error('cron_failure_streak_watchdog.alert_send_failed', { kind: result.kind });
    }
  } catch (err) {
    logger.error('cron_failure_streak_watchdog.alert_send_threw', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
