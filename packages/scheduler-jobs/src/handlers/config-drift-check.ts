/**
 * packages/scheduler-jobs/src/handlers/config-drift-check.ts
 *
 * Config-drift tripwire (R6) — the weekly SCHEDULED DevJock agent-config
 * drift check (Mon 08:00 ET; registered in
 * packages/shared/src/scheduled-cron-jobs.ts). Ported (trimmed — no
 * behavioral replay) from the upstream project
 * packages/scheduler-jobs/src/handlers/grounding-drift-check.ts.
 *
 * The portal's agent behavior lives in DevJock (its model, its attached
 * tools, its prompt stack), none of which repo CI can see. The operator PINS
 * what each agent is expected to look like into client.config.json
 * (`devjock.expectedAgents`, via scripts/devjock/pin-expected-config.mjs);
 * this cron compares the LIVE config (`read_agent_blueprint` + `read_single_prompt` on
 * the same bearer chat uses) against the pins and alerts on any drift
 * (model_mismatch, tool_detached/added, prompt_detached,
 * prompt_marker_missing).
 *
 * On CONFIRMED drift it sends EXACTLY ONE alert via the `sendEmail()`
 * singleton + ONE Sentry capture + ONE audit row. On all-green it writes a
 * quiet audit row + log (NO email). Additionally, ACTIVE agents that have no
 * pin (the env-resolved orchestrator + any `user_types.devjock_agent_id`)
 * are surfaced in the audit row + a warn log — but never emailed — so an
 * unpinned fleet is visible without being noisy.
 *
 * Safety contract (matches the chassis' other crons):
 *   - DORMANT by default — `ENABLE_CONFIG_DRIFT_CHECK !== '1'` → log + return
 *     (no DevJock calls, no DB write). The cron registers but never fires
 *     until the flag is set in prod.
 *   - Skips cleanly if DevJock is unreachable (no token) — recorded as a
 *     skip, NOT drift, so DevJock downtime never wakes anyone. The same
 *     applies per-agent: `agent_unreadable` / `prompt_unreadable` findings
 *     are reachability noise, excluded from the alert set.
 *   - Email degrades cleanly when the provider is dormant (`sendEmail`
 *     returns `misconfigured`; the audit row records that the alert was NOT
 *     sent).
 *   - NEVER throws (every external call is wrapped); logs NO secrets (only
 *     agent ids + drift detail strings, which carry no tokens).
 *   - Reversible: unset the flag + reload.
 *
 * NO 'server-only' import (apps/scheduler is not a Next.js process).
 */

import {
  adminScopedQuery,
  captureExceptionToSentry,
  checkAgentConfigDrift,
  isDevjockEnabled,
  loadExpectedAgentConfigs,
  logger,
  resolveDevjockAgentIdFromEnv,
  sendEmail,
  type ConfigDriftReport,
  type DriftFinding,
  type ExpectedAgentConfig,
  type SendEmailOptions,
  type SendEmailResult,
} from '@client/shared';
import { auditLog as auditLogTable, db, userTypes } from '@client/db';
import { and, eq, isNotNull } from 'drizzle-orm';

const ALERT_DETAIL_TRUNCATE = 4_000;

// ── Pure helpers (unit-tested directly) ──────────────────────────────────────

/** The cron is dormant unless `ENABLE_CONFIG_DRIFT_CHECK === '1'`. */
export function isConfigDriftCheckEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.ENABLE_CONFIG_DRIFT_CHECK === '1';
}

/** Alert recipient — the dedicated override, else the internal-alert recipient. */
export function resolveAlertRecipient(
  env: Record<string, string | undefined> = process.env
): string | null {
  const to = env.CONFIG_DRIFT_ALERT_EMAIL ?? env.SECURITY_ALERT_TO_EMAIL;
  return to && to.trim().length > 0 ? to.trim() : null;
}

/** Render the alert email body from the confirmed drift findings. No secrets. */
export function renderConfigDriftAlert(input: { findings: DriftFinding[] }): {
  subject: string;
  text: string;
} {
  const total = input.findings.length;
  const subject = `[portal] DevJock agent config drift — ${total} finding${total === 1 ? '' : 's'}`;

  const lines: string[] = [];
  lines.push('Weekly config-drift check found the live DevJock agent config');
  lines.push('has drifted from the pinned expectations (client.config.json');
  lines.push('devjock.expectedAgents).');
  lines.push('');
  for (const f of input.findings) {
    lines.push(`  - [${f.slug} #${f.agentId}] ${f.kind}: ${f.detail}`);
  }
  lines.push('');
  lines.push('Triage: docs/runbooks/config-drift-check.md');
  lines.push('If this is a SANCTIONED change, re-pin in the same working session:');
  lines.push('  node scripts/devjock/pin-expected-config.mjs');

  return { subject, text: lines.join('\n').slice(0, ALERT_DETAIL_TRUNCATE) };
}

/**
 * Active agent ids not covered by a pin. Surfaced in the audit row + a warn
 * log (never emailed) so an unpinned fleet is visible without being noisy.
 */
export function findUnpinnedAgentIds(
  activeAgentIds: readonly number[],
  pinned: readonly ExpectedAgentConfig[]
): number[] {
  const pinnedIds = new Set(pinned.map((p) => p.agentId));
  return Array.from(new Set(activeAgentIds))
    .filter((id) => !pinnedIds.has(id))
    .sort((a, b) => a - b);
}

// ── Dependency seam (so the impl is unit-testable with no network/DB) ─────────

export interface ConfigDriftCheckDeps {
  /** Whether DevJock is reachable at all. */
  devjockEnabled: () => boolean;
  /** Load the pinned expectations from client.config.json. */
  loadExpected: () => { configs: ExpectedAgentConfig[]; errors: string[] };
  /** Run the drift detector over the pinned expectations. */
  checkDrift: (registry: readonly ExpectedAgentConfig[]) => Promise<ConfigDriftReport>;
  /**
   * The agent ids currently ACTIVE in the portal: the env-resolved
   * orchestrator + every active user_type's devjock_agent_id. Must not throw.
   */
  listActiveAgentIds: () => Promise<number[]>;
  /** Outbound email singleton. */
  send: (opts: SendEmailOptions) => Promise<SendEmailResult>;
  /** Sentry capture. */
  capture: (error: unknown, tags?: Record<string, string>) => void;
  /** Audit-row writer (defaults to the real adminScopedQuery + db.insert). */
  writeAudit: (row: ConfigDriftAuditRow) => Promise<void>;
  /** Env accessor (defaults to process.env). */
  env: Record<string, string | undefined>;
  /** Clock (defaults to Date.now). */
  nowMs: () => number;
}

export interface ConfigDriftAuditRow {
  actionType: string;
  payloadJson: Record<string, unknown>;
  auditReason: string;
}

async function defaultWriteAudit(row: ConfigDriftAuditRow): Promise<void> {
  try {
    await adminScopedQuery(`${row.actionType}.audit_write`, async () =>
      db.insert(auditLogTable).values({
        actionType: row.actionType,
        actorUserId: null,
        targetType: 'system',
        targetId: null,
        payloadJson: row.payloadJson,
        auditReason: row.auditReason,
        createdAt: new Date(),
      })
    );
  } catch (auditErr) {
    logger.error('config_drift_check.audit_write_failed', {
      action_type: row.actionType,
      error: auditErr instanceof Error ? auditErr.message : String(auditErr),
    });
  }
}

async function defaultListActiveAgentIds(): Promise<number[]> {
  const ids: number[] = [];
  const orchestratorId = resolveDevjockAgentIdFromEnv('DEVJOCK_ORCHESTRATOR_AGENT_ID');
  if (orchestratorId !== null) ids.push(orchestratorId);
  try {
    const rows = await adminScopedQuery('cron.config_drift_check.user_types_read', async () =>
      db
        .select({ devjockAgentId: userTypes.devjockAgentId })
        .from(userTypes)
        .where(and(eq(userTypes.active, true), isNotNull(userTypes.devjockAgentId)))
    );
    for (const row of rows) {
      if (typeof row.devjockAgentId === 'number' && row.devjockAgentId > 0) {
        ids.push(row.devjockAgentId);
      }
    }
  } catch (err) {
    logger.warn('config_drift_check.user_types_read_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return ids;
}

function defaultDeps(): ConfigDriftCheckDeps {
  return {
    devjockEnabled: isDevjockEnabled,
    loadExpected: () => loadExpectedAgentConfigs(),
    checkDrift: (registry) => checkAgentConfigDrift(registry),
    listActiveAgentIds: defaultListActiveAgentIds,
    send: sendEmail,
    capture: captureExceptionToSentry,
    writeAudit: defaultWriteAudit,
    env: process.env,
    nowMs: () => Date.now(),
  };
}

// ── Entry points ─────────────────────────────────────────────────────────────

/** Dispatch entry point (cron natural tick + admin trigger-now). */
export async function runConfigDriftCheck(): Promise<void> {
  return runConfigDriftCheckImpl();
}

export async function runConfigDriftCheckImpl(
  overrides: Partial<ConfigDriftCheckDeps> = {}
): Promise<void> {
  const deps: ConfigDriftCheckDeps = { ...defaultDeps(), ...overrides };
  const startedAtMs = deps.nowMs();

  // 1. Dormancy gate — no DevJock calls, no DB write.
  if (!isConfigDriftCheckEnabled(deps.env)) {
    logger.info('config_drift_check.dormant.flag_off', {
      note: 'ENABLE_CONFIG_DRIFT_CHECK is not "1". Cron registered but inert; no live calls, no DB write, no email.',
    });
    return;
  }

  // 2. DevJock reachability — skip cleanly if there is no transport at all.
  if (!deps.devjockEnabled()) {
    logger.info('config_drift_check.skipped.devjock_unreachable', {
      note: 'DevJock disabled (no token). Skipping; not a drift.',
    });
    await deps.writeAudit({
      actionType: 'cron.config_drift_check.skipped',
      payloadJson: { reason: 'devjock_unreachable' },
      auditReason: `Config-drift-check skipped at ${new Date().toISOString()} — DevJock unreachable (no token)`,
    });
    return;
  }

  // 3. Load the pinned expectations. Loader never throws; malformed entries
  //    surface as error strings (logged + audited, never alerted).
  const { configs: pinned, errors: pinErrors } = deps.loadExpected();
  if (pinErrors.length > 0) {
    logger.warn('config_drift_check.pin_errors', { errors: pinErrors.slice(0, 10) });
  }

  // 4. Unpinned-agent visibility (audit + warn log only; never emailed).
  let activeAgentIds: number[] = [];
  try {
    activeAgentIds = await deps.listActiveAgentIds();
  } catch (err) {
    logger.warn('config_drift_check.active_agents_read_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const unpinnedAgentIds = findUnpinnedAgentIds(activeAgentIds, pinned);
  if (unpinnedAgentIds.length > 0) {
    logger.warn('config_drift_check.unpinned_agents', {
      unpinned_agent_ids: unpinnedAgentIds,
      note: 'Active agents without a pinned expectation — run scripts/devjock/pin-expected-config.mjs to cover them.',
    });
  }

  // 5. Nothing pinned — a valid state on a fresh fork: quiet audit row, done.
  if (pinned.length === 0) {
    await deps.writeAudit({
      actionType: 'cron.config_drift_check.completed',
      payloadJson: {
        outcome: 'nothing_pinned',
        unpinnedAgentIds,
        pinErrors: pinErrors.slice(0, 10),
        durationMs: deps.nowMs() - startedAtMs,
      },
      auditReason: `Config-drift-check at ${new Date().toISOString()} — no expectations pinned in client.config.json (devjock.expectedAgents); ${unpinnedAgentIds.length} active agent(s) unpinned`,
    });
    return;
  }

  // 6. Drift detector (deterministic; read_agent_blueprint + read_single_prompt).
  let report: ConfigDriftReport;
  try {
    report = await deps.checkDrift(pinned);
  } catch (err) {
    logger.error('config_drift_check.check_threw', {
      error: err instanceof Error ? err.message : String(err),
    });
    report = { results: [], findings: [], ok: true };
  }

  // `agent_unreadable` / `prompt_unreadable` are reachability noise, not
  // drift — exclude them from the alert set (a DevJock read hiccup shouldn't
  // wake anyone). They still land in the audit row for visibility.
  const driftFindings = report.findings.filter(
    (f) => f.kind !== 'agent_unreadable' && f.kind !== 'prompt_unreadable'
  );
  const unreadableFindings = report.findings.filter(
    (f) => f.kind === 'agent_unreadable' || f.kind === 'prompt_unreadable'
  );

  if (driftFindings.length > 0) {
    await emitDriftAlert(deps, {
      findings: driftFindings,
      unreadableCount: unreadableFindings.length,
      unpinnedAgentIds,
      agentsChecked: report.results.length,
      startedAtMs,
    });
    return;
  }

  // 7. All-green — quiet audit row + log, NO email.
  logger.info('config_drift_check.all_green', {
    agents_checked: report.results.length,
    unreadable_findings: unreadableFindings.length,
    unpinned_agents: unpinnedAgentIds.length,
    duration_ms: deps.nowMs() - startedAtMs,
  });
  await deps.writeAudit({
    actionType: 'cron.config_drift_check.completed',
    payloadJson: {
      outcome: 'all_green',
      agentsChecked: report.results.length,
      driftFindings: 0,
      unreadableFindings: unreadableFindings.slice(0, 20),
      unpinnedAgentIds,
      pinErrors: pinErrors.slice(0, 10),
      durationMs: deps.nowMs() - startedAtMs,
    },
    auditReason: `Config-drift-check all-green at ${new Date().toISOString()} (agents=${report.results.length}; drift=0; unreadable=${unreadableFindings.length}; unpinned=${unpinnedAgentIds.length})`,
  });
}

interface EmitAlertInput {
  findings: DriftFinding[];
  unreadableCount: number;
  unpinnedAgentIds: number[];
  agentsChecked: number;
  startedAtMs: number;
}

/** Send EXACTLY ONE email + ONE Sentry capture + ONE audit row for drift. */
async function emitDriftAlert(deps: ConfigDriftCheckDeps, input: EmitAlertInput): Promise<void> {
  const { subject, text } = renderConfigDriftAlert({ findings: input.findings });

  // Sentry (one capture).
  try {
    deps.capture(new Error(subject), {
      area: 'config_drift_check',
      findings: String(input.findings.length),
    });
  } catch {
    /* capture is already fail-safe; belt-and-suspenders */
  }

  // Email (one send, if a recipient is configured; degrades cleanly when the
  // provider is dormant — `misconfigured` is recorded, never thrown).
  let emailResult: SendEmailResult | { ok: false; kind: 'no_recipient' } = {
    ok: false,
    kind: 'no_recipient',
  };
  const to = resolveAlertRecipient(deps.env);
  if (to) {
    try {
      emailResult = await deps.send({
        to,
        from: deps.env.SECURITY_ALERT_FROM_EMAIL || undefined,
        subject,
        text,
        idempotencyKey: `config_drift_alert:${new Date().toISOString().slice(0, 13)}`,
      });
    } catch (err) {
      logger.error('config_drift_check.alert_send_threw', {
        error: err instanceof Error ? err.message : String(err),
      });
      emailResult = { ok: false, provider: 'resend', kind: 'send-failed', error: 'threw' };
    }
  } else {
    logger.warn('config_drift_check.no_alert_recipient', {
      note: 'Neither CONFIG_DRIFT_ALERT_EMAIL nor SECURITY_ALERT_TO_EMAIL is set; Sentry + audit only.',
    });
  }

  logger.error('config_drift_check.drift_detected', {
    drift_findings: input.findings.length,
    unreadable_findings: input.unreadableCount,
    unpinned_agents: input.unpinnedAgentIds.length,
    email_ok: emailResult.ok,
    email_kind: emailResult.ok ? 'sent' : emailResult.kind,
    duration_ms: deps.nowMs() - input.startedAtMs,
  });

  await deps.writeAudit({
    actionType: 'cron.config_drift_check.drift_detected',
    payloadJson: {
      driftFindings: input.findings.slice(0, 20),
      totalDriftFindings: input.findings.length,
      unreadableFindings: input.unreadableCount,
      unpinnedAgentIds: input.unpinnedAgentIds,
      agentsChecked: input.agentsChecked,
      emailOk: emailResult.ok,
      emailKind: emailResult.ok ? 'sent' : emailResult.kind,
      durationMs: deps.nowMs() - input.startedAtMs,
    },
    auditReason: `Config-drift-check CONFIRMED ${input.findings.length} drift finding(s) at ${new Date().toISOString()} — alert ${emailResult.ok ? 'sent' : 'NOT sent'}`,
  });
}
