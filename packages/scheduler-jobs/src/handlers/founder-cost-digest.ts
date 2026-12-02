/**
 * packages/scheduler-jobs/src/handlers/founder-cost-digest.ts
 *
 * R7 — Founder cost digest: real daily AI-spend rollup emailed to the
 * founder(s), computed from `agent_invocations` (which, post-migration 0002 /
 * PR #38, carries DevJock's REAL billing-ledger figures: 8-decimal `cost_usd`
 * with `usage_source='devjock_billing'` + `devjock_chat_id`).
 *
 * NOT a new cron. This module is invoked by the EXISTING `daily-health-rollup`
 * handler (06:15 ET daily) — the "cost spend" dimension its P15-89 docstring
 * always promised. See `daily-health-rollup.ts` for the wiring.
 *
 * Per-tick behavior:
 *   1. Compute the previous full America/New_York day's boundaries (DST-safe,
 *      via the shared `business-day-window` Intl helpers) plus the trailing
 *      7-ET-day window that precedes it.
 *   2. Aggregate yesterday's `agent_invocations` (soft-deleted rows excluded;
 *      time axis = `started_at`, which is indexed): total cost, invocation
 *      count, error count, cost by agent slug (top 5 + "other" remainder),
 *      and cost split by usage_source (real `devjock_billing` vs estimate).
 *   3. Anomaly flag: yesterday's total ≥ 3× the trailing-7-day daily average
 *      AND ≥ a $0.50 floor (so tiny absolute numbers never page). Flagged
 *      digests get an "[ANOMALY] " subject prefix.
 *   4. Resolve recipients: `users` rows with role='founder', not soft-deleted,
 *      and `daily_guidance_enabled=true` (the existing per-user opt-out lever,
 *      toggleable at /admin/users/<id> — S149 Path BZ).
 *   5. Send ONE email per ET day via the `sendEmail` singleton:
 *        - DB-side dedup: a `cron.daily_health_rollup.digest_email_sent`
 *          audit row written since today's ET midnight ⇒ skip (admin
 *          trigger-now after the natural tick does not double-send).
 *        - Provider-side dedup: Resend Idempotency-Key
 *          `founder-cost-digest:<YYYY-MM-DD>` (24h cache; S120 pattern).
 *        - Email dormant/unconfigured (`sendEmail` → kind:'misconfigured',
 *          e.g. EMAIL_PROVIDER unset outside prod-shape env) ⇒ log + skip
 *          cleanly. NEVER throws out of `runFounderCostDigest`.
 *   6. On a successful send, write the `digest_email_sent` audit row (covered
 *      by the `cron` prefix rule in audit-log-redaction-rules — keep-all).
 *
 * Deps-injected: `runFounderCostDigest(overrides)` takes the DB fetchers +
 * `sendEmail` as injectable deps so the unit suite drives every outcome with
 * fake rows. The compute core (`computeDigestWindows`,
 * `computeFounderCostDigest`, `isAnomalousSpend`,
 * `renderFounderCostDigestEmailText`) is pure.
 *
 * Audit-payload hygiene (S88 canon): the run result that flows into the
 * rollup's completion audit row carries counts + outcome enums only — never
 * recipient emails; error text is scrubbed via `sanitizeAuditText`.
 */

import {
  addLocalDays,
  adminScopedQuery,
  localYmd,
  logger,
  sendEmail,
  zonedMidnightUtcMs,
  type SendEmailResult,
} from '@client/shared';
import { agentInvocations, auditLog as auditLogTable, db, users } from '@client/db';
import { and, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DIGEST_TIMEZONE = 'America/New_York';
/** Yesterday ≥ this multiple of the trailing-7-day daily average ⇒ anomaly. */
export const ANOMALY_MULTIPLIER = 3;
/** Absolute floor — totals under this never flag (noise guard on tiny spend). */
export const ANOMALY_FLOOR_USD = 0.5;
export const TOP_AGENTS_LIMIT = 5;
export const TRAILING_WINDOW_DAYS = 7;
/** `agent_invocations.usage_source` value meaning "real DevJock billing". */
export const REAL_USAGE_SOURCE = 'devjock_billing';
/** Audit action_type for the per-day send marker (DB-side dedup anchor). */
export const DIGEST_SENT_AUDIT_ACTION = 'cron.daily_health_rollup.digest_email_sent';

/** R2 — spend-ceiling audit actions counted into the digest. */
export const CEILING_HARD_AUDIT_ACTION = 'devjock.ceiling_exceeded';
export const CEILING_WARN_AUDIT_ACTION = 'devjock.ceiling_soft_warn';

// ---------------------------------------------------------------------------
// Pure: window math
// ---------------------------------------------------------------------------

export interface DigestWindows {
  /** The ET calendar day being summarized (yesterday), as `YYYY-MM-DD`. */
  digestDate: string;
  /** 00:00 ET of the digest day (inclusive), UTC ms. */
  dayStartMs: number;
  /** 00:00 ET of today (exclusive bound; also the dedup lower bound), UTC ms. */
  dayEndMs: number;
  /** 00:00 ET of digestDate − 7 days (trailing window start, inclusive), UTC ms. */
  trailingStartMs: number;
}

/**
 * Previous-full-ET-day window for a tick at `now`, plus the trailing
 * 7-ET-day window `[trailingStartMs, dayStartMs)` used for the daily average.
 * DST-correct via the shared two-pass Intl helpers (business-day-window).
 */
export function computeDigestWindows(now: Date, tz: string = DIGEST_TIMEZONE): DigestWindows {
  const today = localYmd(now.getTime(), tz);
  const digestDay = addLocalDays(today, -1);
  const trailingStart = addLocalDays(digestDay, -TRAILING_WINDOW_DAYS);
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  return {
    digestDate: `${digestDay.year}-${pad2(digestDay.month)}-${pad2(digestDay.day)}`,
    dayStartMs: zonedMidnightUtcMs(digestDay, tz),
    dayEndMs: zonedMidnightUtcMs(today, tz),
    trailingStartMs: zonedMidnightUtcMs(trailingStart, tz),
  };
}

// ---------------------------------------------------------------------------
// Pure: digest computation
// ---------------------------------------------------------------------------

/** One SQL GROUP BY (agent_id, usage_source) aggregate row (or a fake in tests). */
export interface AgentSourceAggRow {
  agentId: string;
  usageSource: string | null;
  /** SUM(cost_usd) — DECIMAL arrives as a string from mysql2. */
  costUsd: string | number;
  invocationCount: number;
  errorCount: number;
}

export interface DigestAgentLine {
  agentId: string;
  costUsd: number;
  invocationCount: number;
}

export interface FounderCostDigest {
  digestDate: string;
  totalCostUsd: number;
  invocationCount: number;
  errorCount: number;
  /** Top agents by spend, descending; ties broken by slug for determinism. */
  topAgents: DigestAgentLine[];
  /** Spend + agent count beyond the top-N cut. */
  otherAgentsCostUsd: number;
  otherAgentsCount: number;
  /** usage_source='devjock_billing' split (real billing-ledger figures). */
  realCostUsd: number;
  realInvocationCount: number;
  /** Everything else ('char_based' heuristic + NULL pre-feature rows). */
  estimatedCostUsd: number;
  estimatedInvocationCount: number;
  trailingDailyAvgUsd: number;
  trailingWindowDays: number;
  anomaly: boolean;
  subject: string;
  /** R2 — spend-ceiling events in the digest day (from audit_log). */
  ceilingHardCount: number;
  ceilingWarnCount: number;
}

/** Anomaly rule: ≥ floor AND ≥ multiplier × trailing daily average. */
export function isAnomalousSpend(totalUsd: number, trailingDailyAvgUsd: number): boolean {
  return totalUsd >= ANOMALY_FLOOR_USD && totalUsd >= ANOMALY_MULTIPLIER * trailingDailyAvgUsd;
}

/**
 * `$` money formatting at digest precision: 2 decimals when the sub-cent
 * digits are zero, else the full 4 (per-chat costs on cheap models run well
 * below $0.01 — see the migration-0002 scale-8 rationale).
 */
export function formatUsd(n: number): string {
  const fixed4 = n.toFixed(4);
  return `$${fixed4.endsWith('00') ? n.toFixed(2) : fixed4}`;
}

/**
 * Pure compute core: fold the grouped aggregates + trailing total into the
 * digest struct (including the rendered subject line).
 */
export function computeFounderCostDigest(input: {
  digestDate: string;
  aggRows: AgentSourceAggRow[];
  trailingTotalUsd: string | number;
  trailingWindowDays?: number;
  /** R2 — spend-ceiling event counts for the digest day (defaults 0/0). */
  ceilingCounts?: { hardCount: number; warnCount: number };
}): FounderCostDigest {
  const trailingWindowDays = input.trailingWindowDays ?? TRAILING_WINDOW_DAYS;

  let totalCostUsd = 0;
  let invocationCount = 0;
  let errorCount = 0;
  let realCostUsd = 0;
  let realInvocationCount = 0;
  let estimatedCostUsd = 0;
  let estimatedInvocationCount = 0;
  const byAgent = new Map<string, DigestAgentLine>();

  for (const row of input.aggRows) {
    const cost = Number(row.costUsd);
    const count = Number(row.invocationCount);
    totalCostUsd += cost;
    invocationCount += count;
    errorCount += Number(row.errorCount);
    if (row.usageSource === REAL_USAGE_SOURCE) {
      realCostUsd += cost;
      realInvocationCount += count;
    } else {
      estimatedCostUsd += cost;
      estimatedInvocationCount += count;
    }
    const agent = byAgent.get(row.agentId) ?? {
      agentId: row.agentId,
      costUsd: 0,
      invocationCount: 0,
    };
    agent.costUsd += cost;
    agent.invocationCount += count;
    byAgent.set(row.agentId, agent);
  }

  const agentsSorted = Array.from(byAgent.values()).sort(
    (a, b) => b.costUsd - a.costUsd || a.agentId.localeCompare(b.agentId)
  );
  const topAgents = agentsSorted.slice(0, TOP_AGENTS_LIMIT);
  const rest = agentsSorted.slice(TOP_AGENTS_LIMIT);
  const otherAgentsCostUsd = rest.reduce((sum, a) => sum + a.costUsd, 0);

  const trailingDailyAvgUsd = Number(input.trailingTotalUsd) / trailingWindowDays;
  const anomaly = isAnomalousSpend(totalCostUsd, trailingDailyAvgUsd);

  const subject = `${anomaly ? '[ANOMALY] ' : ''}Founder cost digest — ${input.digestDate} — ${formatUsd(totalCostUsd)}`;

  return {
    digestDate: input.digestDate,
    totalCostUsd,
    invocationCount,
    errorCount,
    topAgents,
    otherAgentsCostUsd,
    otherAgentsCount: rest.length,
    realCostUsd,
    realInvocationCount,
    estimatedCostUsd,
    estimatedInvocationCount,
    trailingDailyAvgUsd,
    trailingWindowDays,
    anomaly,
    subject,
    ceilingHardCount: input.ceilingCounts?.hardCount ?? 0,
    ceilingWarnCount: input.ceilingCounts?.warnCount ?? 0,
  };
}

/** Plain-text email body (the ops-alert fleet is text-first; no HTML variant). */
export function renderFounderCostDigestEmailText(digest: FounderCostDigest): string {
  const lines: string[] = [
    `Founder cost digest for ${digest.digestDate} (${DIGEST_TIMEZONE} day)`,
    ``,
    `Total spend:     ${formatUsd(digest.totalCostUsd)} across ${digest.invocationCount} agent invocation(s)`,
    `Errors:          ${digest.errorCount} invocation(s) with an error`,
    `Trailing ${digest.trailingWindowDays}-day: ${formatUsd(digest.trailingDailyAvgUsd)}/day average`,
    digest.anomaly
      ? `Anomaly:         FLAGGED — yesterday >= ${ANOMALY_MULTIPLIER}x the trailing daily average (floor ${formatUsd(ANOMALY_FLOOR_USD)})`
      : `Anomaly:         none (yesterday < ${ANOMALY_MULTIPLIER}x trailing daily average, or under the ${formatUsd(ANOMALY_FLOOR_USD)} floor)`,
    ``,
    `Cost by agent (top ${TOP_AGENTS_LIMIT}):`,
  ];
  if (digest.topAgents.length === 0) {
    lines.push(`  (no agent invocations recorded)`);
  } else {
    for (const agent of digest.topAgents) {
      lines.push(
        `  ${agent.agentId.padEnd(32)} ${formatUsd(agent.costUsd)}  (${agent.invocationCount} invocation(s))`
      );
    }
    if (digest.otherAgentsCount > 0) {
      lines.push(
        `  (+ ${digest.otherAgentsCount} more agent(s), ${formatUsd(digest.otherAgentsCostUsd)})`
      );
    }
  }
  lines.push(
    ``,
    `Cost by usage source:`,
    `  real (${REAL_USAGE_SOURCE}):     ${formatUsd(digest.realCostUsd)}  (${digest.realInvocationCount} invocation(s))`,
    `  estimated (char_based/legacy): ${formatUsd(digest.estimatedCostUsd)}  (${digest.estimatedInvocationCount} invocation(s))`,
    ``,
    `Spend-ceiling events (R2):`,
    digest.ceilingHardCount === 0 && digest.ceilingWarnCount === 0
      ? `  none — every run stayed within its per-invocation ceiling`
      : `  ${digest.ceilingHardCount} hard-stopped run(s), ${digest.ceilingWarnCount} soft warning(s) — see audit log (devjock.ceiling_*)`,
    ``,
    `Cron health: this rollup computes no further health dimensions yet —`,
    `see /admin/scheduler-crons for per-cron last-run status.`,
    ``,
    `— daily-health-rollup (06:15 ET). Opt out via /admin/users -> daily guidance toggle.`
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Orchestration (deps-injected; never throws)
// ---------------------------------------------------------------------------

export type DigestEmailOutcome =
  | 'sent'
  | 'skipped_already_sent'
  | 'skipped_no_recipients'
  | 'skipped_email_unconfigured'
  | 'send_failed'
  | 'failed';

/** Run summary that flows into the rollup's completion audit row. */
export interface FounderCostDigestRunResult {
  digestDate: string;
  emailOutcome: DigestEmailOutcome;
  recipientCount: number;
  totalCostUsd: number;
  invocationCount: number;
  errorCount: number;
  anomaly: boolean;
  /** Scrubbed via sanitizeAuditText; null on non-error outcomes. */
  errorDetail: string | null;
}

export interface FounderRecipient {
  email: string;
  name: string | null;
}

export interface FounderCostDigestDeps {
  now: Date;
  env: Record<string, string | undefined>;
  fetchAggRows: (w: DigestWindows) => Promise<AgentSourceAggRow[]>;
  fetchTrailingTotalUsd: (w: DigestWindows) => Promise<string | number>;
  /** R2 — spend-ceiling audit-row counts for the digest day. */
  fetchCeilingEventCounts: (w: DigestWindows) => Promise<{ hardCount: number; warnCount: number }>;
  fetchFounderRecipients: () => Promise<FounderRecipient[]>;
  wasDigestAlreadySentToday: (w: DigestWindows) => Promise<boolean>;
  recordDigestSent: (
    w: DigestWindows,
    digest: FounderCostDigest,
    recipientCount: number,
    providerMessageId: string | null
  ) => Promise<void>;
  sendEmailFn: typeof sendEmail;
}

/**
 * Audit-payload text scrub (keeps the completion-row hygiene guard honest):
 * strips address-shaped text and the credential trigger-words the payload
 * tests grep for. Error detail is for triage, not forensics — Sentry/log
 * lines carry the unscrubbed message.
 */
export function sanitizeAuditText(raw: string): string {
  return raw
    .replace(/\S*@\S*/g, '[email-redacted]')
    .replace(/token|secret|password/gi, '[redacted]')
    .slice(0, 300);
}

function defaultDeps(): FounderCostDigestDeps {
  return {
    now: new Date(),
    env: process.env,
    fetchAggRows: (w) =>
      adminScopedQuery('cron.daily_health_rollup.cost_digest.agg', async () =>
        db
          .select({
            agentId: agentInvocations.agentId,
            usageSource: agentInvocations.usageSource,
            costUsd: sql<string>`COALESCE(SUM(${agentInvocations.costUsd}), 0)`,
            invocationCount: sql<number>`COUNT(*)`,
            errorCount: sql<number>`SUM(CASE WHEN ${agentInvocations.errorMessage} IS NOT NULL THEN 1 ELSE 0 END)`,
          })
          .from(agentInvocations)
          .where(
            and(
              gte(agentInvocations.startedAt, new Date(w.dayStartMs)),
              lt(agentInvocations.startedAt, new Date(w.dayEndMs)),
              isNull(agentInvocations.deletedAt)
            )
          )
          .groupBy(agentInvocations.agentId, agentInvocations.usageSource)
      ),
    fetchTrailingTotalUsd: async (w) => {
      const rows = await adminScopedQuery(
        'cron.daily_health_rollup.cost_digest.trailing',
        async () =>
          db
            .select({
              totalCostUsd: sql<string>`COALESCE(SUM(${agentInvocations.costUsd}), 0)`,
            })
            .from(agentInvocations)
            .where(
              and(
                gte(agentInvocations.startedAt, new Date(w.trailingStartMs)),
                lt(agentInvocations.startedAt, new Date(w.dayStartMs)),
                isNull(agentInvocations.deletedAt)
              )
            )
      );
      return rows[0]?.totalCostUsd ?? 0;
    },
    fetchCeilingEventCounts: async (w) => {
      const rows = await adminScopedQuery(
        'cron.daily_health_rollup.cost_digest.ceiling_events',
        async () =>
          db
            .select({
              actionType: auditLogTable.actionType,
              eventCount: sql<number>`COUNT(*)`,
            })
            .from(auditLogTable)
            .where(
              and(
                inArray(auditLogTable.actionType, [
                  CEILING_HARD_AUDIT_ACTION,
                  CEILING_WARN_AUDIT_ACTION,
                ]),
                gte(auditLogTable.createdAt, new Date(w.dayStartMs)),
                lt(auditLogTable.createdAt, new Date(w.dayEndMs))
              )
            )
            .groupBy(auditLogTable.actionType)
      );
      let hardCount = 0;
      let warnCount = 0;
      for (const row of rows) {
        if (row.actionType === CEILING_HARD_AUDIT_ACTION) hardCount = Number(row.eventCount);
        if (row.actionType === CEILING_WARN_AUDIT_ACTION) warnCount = Number(row.eventCount);
      }
      return { hardCount, warnCount };
    },
    fetchFounderRecipients: () =>
      adminScopedQuery('cron.daily_health_rollup.cost_digest.recipients', async () =>
        db
          .select({ email: users.email, name: users.name })
          .from(users)
          .where(
            and(
              eq(users.role, 'founder'),
              isNull(users.deletedAt),
              eq(users.dailyGuidanceEnabled, true)
            )
          )
      ),
    wasDigestAlreadySentToday: async (w) => {
      const rows = await adminScopedQuery(
        'cron.daily_health_rollup.cost_digest.dedup_check',
        async () =>
          db
            .select({ id: auditLogTable.id })
            .from(auditLogTable)
            .where(
              and(
                eq(auditLogTable.actionType, DIGEST_SENT_AUDIT_ACTION),
                gte(auditLogTable.createdAt, new Date(w.dayEndMs))
              )
            )
            .limit(1)
      );
      return rows.length > 0;
    },
    recordDigestSent: async (w, digest, recipientCount, providerMessageId) => {
      await adminScopedQuery(`${DIGEST_SENT_AUDIT_ACTION}.audit_write`, async () =>
        db.insert(auditLogTable).values({
          actionType: DIGEST_SENT_AUDIT_ACTION,
          actorUserId: null,
          targetType: 'system',
          targetId: null,
          payloadJson: {
            digestDate: digest.digestDate,
            recipientCount,
            totalCostUsd: digest.totalCostUsd,
            invocationCount: digest.invocationCount,
            errorCount: digest.errorCount,
            anomaly: digest.anomaly,
            providerMessageId,
          },
          auditReason: `Founder cost digest for ${digest.digestDate} emailed to ${recipientCount} founder(s) (total=${formatUsd(digest.totalCostUsd)} anomaly=${digest.anomaly})`,
          createdAt: new Date(),
        })
      );
    },
    sendEmailFn: sendEmail,
  };
}

/**
 * Compute + send the founder cost digest. Never throws — every failure path
 * degrades to a discriminated `emailOutcome` for the completion audit row.
 */
export async function runFounderCostDigest(
  overrides: Partial<FounderCostDigestDeps> = {}
): Promise<FounderCostDigestRunResult> {
  const deps: FounderCostDigestDeps = { ...defaultDeps(), ...overrides };
  const windows = computeDigestWindows(deps.now);
  const base = {
    digestDate: windows.digestDate,
    recipientCount: 0,
    totalCostUsd: 0,
    invocationCount: 0,
    errorCount: 0,
    anomaly: false,
    errorDetail: null,
  };

  try {
    if (await deps.wasDigestAlreadySentToday(windows)) {
      logger.info('cron.daily_health_rollup.cost_digest.skipped_already_sent', {
        digestDate: windows.digestDate,
      });
      return { ...base, emailOutcome: 'skipped_already_sent' };
    }

    const [aggRows, trailingTotalUsd, ceilingCounts] = await Promise.all([
      deps.fetchAggRows(windows),
      deps.fetchTrailingTotalUsd(windows),
      deps.fetchCeilingEventCounts(windows),
    ]);
    const digest = computeFounderCostDigest({
      digestDate: windows.digestDate,
      aggRows,
      trailingTotalUsd,
      ceilingCounts,
    });
    const digestBase = {
      ...base,
      totalCostUsd: digest.totalCostUsd,
      invocationCount: digest.invocationCount,
      errorCount: digest.errorCount,
      anomaly: digest.anomaly,
    };

    const recipients = await deps.fetchFounderRecipients();
    if (recipients.length === 0) {
      logger.warn('cron.daily_health_rollup.cost_digest.no_recipients', {
        digestDate: windows.digestDate,
        note: "No users with role='founder', deleted_at IS NULL, daily_guidance_enabled=1",
      });
      return { ...digestBase, emailOutcome: 'skipped_no_recipients' };
    }

    const result: SendEmailResult = await deps.sendEmailFn(
      {
        to: recipients.map((r) => (r.name ? { address: r.email, name: r.name } : r.email)),
        // Optional category FROM (SECURITY_ALERT_FROM_EMAIL precedent) —
        // falls through to the provider default when unset.
        from: deps.env.COST_DIGEST_FROM_EMAIL,
        subject: digest.subject,
        text: renderFounderCostDigestEmailText(digest),
        tags: {
          category: 'founder-cost-digest',
          digest_date: digest.digestDate,
        },
        // Provider-side one-per-day dedup (Resend caches 24h; S120).
        idempotencyKey: `founder-cost-digest:${digest.digestDate}`,
      },
      deps.env
    );

    if (!result.ok) {
      if (result.kind === 'misconfigured') {
        // Dormant-by-default email substrate: skip cleanly, no throw. The
        // digest simply starts arriving once EMAIL_PROVIDER (+ creds) is set.
        logger.info('cron.daily_health_rollup.cost_digest.skipped_email_unconfigured', {
          digestDate: windows.digestDate,
          provider: result.provider,
          reason: result.reason,
        });
        return {
          ...digestBase,
          recipientCount: recipients.length,
          emailOutcome: 'skipped_email_unconfigured',
          errorDetail: sanitizeAuditText(result.reason),
        };
      }
      logger.error('cron.daily_health_rollup.cost_digest.send_failed', {
        digestDate: windows.digestDate,
        provider: result.provider,
        error: result.error instanceof Error ? result.error.message : String(result.error),
      });
      return {
        ...digestBase,
        recipientCount: recipients.length,
        emailOutcome: 'send_failed',
        errorDetail: sanitizeAuditText(
          result.error instanceof Error ? result.error.message : String(result.error)
        ),
      };
    }

    try {
      await deps.recordDigestSent(windows, digest, recipients.length, result.providerMessageId);
    } catch (auditErr) {
      // Non-fatal: the provider-side idempotency key still guards a re-tick.
      logger.error('cron.daily_health_rollup.cost_digest.sent_audit_write_failed', {
        digestDate: windows.digestDate,
        error: auditErr instanceof Error ? auditErr.message : String(auditErr),
      });
    }

    logger.info('cron.daily_health_rollup.cost_digest.sent', {
      digestDate: windows.digestDate,
      recipientCount: recipients.length,
      totalCostUsd: digest.totalCostUsd,
      anomaly: digest.anomaly,
    });
    return { ...digestBase, recipientCount: recipients.length, emailOutcome: 'sent' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('cron.daily_health_rollup.cost_digest.failed', {
      digestDate: windows.digestDate,
      error: msg,
    });
    return { ...base, emailOutcome: 'failed', errorDetail: sanitizeAuditText(msg) };
  }
}
