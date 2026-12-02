/**
 * packages/scheduler-jobs/src/handlers/config-drift-check.test.ts
 *
 * Config-drift tripwire (R6) — handler coverage via the deps seam (no
 * network, no DB). Mirrors the daily-health-rollup mock shape for the
 * @client/shared / @client/db module mocks.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock('@client/shared', () => ({
  adminScopedQuery: (_reason: unknown, fn: () => Promise<unknown>) => fn(),
  captureExceptionToSentry: vi.fn(),
  checkAgentConfigDrift: vi.fn(),
  isDevjockEnabled: () => false,
  loadExpectedAgentConfigs: vi.fn(),
  resolveDevjockAgentIdFromEnv: () => null,
  sendEmail: vi.fn(),
  logger: {
    info: (...args: unknown[]) => mocks.loggerInfo(...args),
    warn: (...args: unknown[]) => mocks.loggerWarn(...args),
    error: (...args: unknown[]) => mocks.loggerError(...args),
  },
}));

vi.mock('@client/db', () => ({
  db: {},
  auditLog: { __proxy: 'auditLog' },
  userTypes: { __proxy: 'userTypes' },
}));

import {
  findUnpinnedAgentIds,
  isConfigDriftCheckEnabled,
  renderConfigDriftAlert,
  resolveAlertRecipient,
  runConfigDriftCheckImpl,
  type ConfigDriftAuditRow,
  type ConfigDriftCheckDeps,
} from './config-drift-check';
import type { ConfigDriftReport, DriftFinding, ExpectedAgentConfig } from '@client/shared';

// ── Fixtures ─────────────────────────────────────────────────────────────────

function pinnedAgent(overrides: Partial<ExpectedAgentConfig> = {}): ExpectedAgentConfig {
  return {
    agentId: 399,
    slug: 'client-ops-orchestrator',
    expectedModelName: 'claude-sonnet-latest',
    expectedPromptIds: [700],
    expectedToolNames: [],
    requiredPromptMarkers: [],
    ...overrides,
  };
}

function finding(overrides: Partial<DriftFinding> = {}): DriftFinding {
  return {
    agentId: 399,
    slug: 'client-ops-orchestrator',
    kind: 'model_mismatch',
    detail: "model expected 'claude-sonnet-latest', live 'openai/gpt-5.5'",
    ...overrides,
  };
}

function cleanReport(agents = 1): ConfigDriftReport {
  return {
    results: Array.from({ length: agents }, (_, i) => ({
      agentId: 399 + i,
      slug: `agent-${i}`,
      findings: [],
      ok: true,
    })),
    findings: [],
    ok: true,
  };
}

function driftReport(findings: DriftFinding[]): ConfigDriftReport {
  return {
    results: [{ agentId: 399, slug: 'client-ops-orchestrator', findings, ok: false }],
    findings,
    ok: false,
  };
}

interface Harness {
  deps: Partial<ConfigDriftCheckDeps>;
  auditRows: ConfigDriftAuditRow[];
  sendCalls: Array<Record<string, unknown>>;
  captureCalls: unknown[];
}

function harness(overrides: Partial<ConfigDriftCheckDeps> = {}): Harness {
  const auditRows: ConfigDriftAuditRow[] = [];
  const sendCalls: Array<Record<string, unknown>> = [];
  const captureCalls: unknown[] = [];
  const deps: Partial<ConfigDriftCheckDeps> = {
    devjockEnabled: () => true,
    loadExpected: () => ({ configs: [pinnedAgent()], errors: [] }),
    checkDrift: async () => cleanReport(),
    listActiveAgentIds: async () => [399],
    send: async (opts) => {
      sendCalls.push(opts as unknown as Record<string, unknown>);
      return { ok: true, provider: 'resend', providerMessageId: 'msg_1' };
    },
    capture: (err) => {
      captureCalls.push(err);
    },
    writeAudit: async (row) => {
      auditRows.push(row);
    },
    env: {
      ENABLE_CONFIG_DRIFT_CHECK: '1',
      SECURITY_ALERT_TO_EMAIL: 'alerts@example.com',
    },
    nowMs: () => 1_000,
    ...overrides,
  };
  return { deps, auditRows, sendCalls, captureCalls };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ── Pure helpers ─────────────────────────────────────────────────────────────

describe('pure helpers', () => {
  it('isConfigDriftCheckEnabled only on the literal "1"', () => {
    expect(isConfigDriftCheckEnabled({ ENABLE_CONFIG_DRIFT_CHECK: '1' })).toBe(true);
    expect(isConfigDriftCheckEnabled({ ENABLE_CONFIG_DRIFT_CHECK: 'true' })).toBe(false);
    expect(isConfigDriftCheckEnabled({})).toBe(false);
  });

  it('resolveAlertRecipient prefers the dedicated override, trims, null when unset', () => {
    expect(
      resolveAlertRecipient({
        CONFIG_DRIFT_ALERT_EMAIL: ' drift@example.com ',
        SECURITY_ALERT_TO_EMAIL: 'sec@example.com',
      })
    ).toBe('drift@example.com');
    expect(resolveAlertRecipient({ SECURITY_ALERT_TO_EMAIL: 'sec@example.com' })).toBe(
      'sec@example.com'
    );
    expect(resolveAlertRecipient({ CONFIG_DRIFT_ALERT_EMAIL: '  ' })).toBeNull();
    expect(resolveAlertRecipient({})).toBeNull();
  });

  it('renderConfigDriftAlert lists every finding + the re-pin instruction', () => {
    const { subject, text } = renderConfigDriftAlert({
      findings: [finding(), finding({ kind: 'tool_added', detail: "unexpected tool 'x'" })],
    });
    expect(subject).toContain('2 findings');
    expect(text).toContain('model_mismatch');
    expect(text).toContain("unexpected tool 'x'");
    expect(text).toContain('pin-expected-config.mjs');
    expect(text).toContain('docs/runbooks/config-drift-check.md');
  });

  it('findUnpinnedAgentIds dedupes, sorts, and excludes pinned ids', () => {
    expect(findUnpinnedAgentIds([500, 399, 500, 401], [pinnedAgent()])).toEqual([401, 500]);
    expect(findUnpinnedAgentIds([399], [pinnedAgent()])).toEqual([]);
  });
});

// ── Handler flow ─────────────────────────────────────────────────────────────

describe('runConfigDriftCheckImpl', () => {
  it('dormant flag off → no reads, no audit row, no email', async () => {
    const loadExpected = vi.fn();
    const h = harness({ env: {}, loadExpected });
    await runConfigDriftCheckImpl(h.deps);
    expect(loadExpected).not.toHaveBeenCalled();
    expect(h.auditRows).toEqual([]);
    expect(h.sendCalls).toEqual([]);
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      'config_drift_check.dormant.flag_off',
      expect.anything()
    );
  });

  it('DevJock unreachable → one skipped audit row, no email, no drift check', async () => {
    const checkDrift = vi.fn();
    const h = harness({ devjockEnabled: () => false, checkDrift });
    await runConfigDriftCheckImpl(h.deps);
    expect(checkDrift).not.toHaveBeenCalled();
    expect(h.auditRows).toHaveLength(1);
    expect(h.auditRows[0]?.actionType).toBe('cron.config_drift_check.skipped');
    expect(h.sendCalls).toEqual([]);
  });

  it('nothing pinned → quiet completed row with unpinned active agents listed', async () => {
    const checkDrift = vi.fn();
    const h = harness({
      loadExpected: () => ({ configs: [], errors: [] }),
      listActiveAgentIds: async () => [399, 512],
      checkDrift,
    });
    await runConfigDriftCheckImpl(h.deps);
    expect(checkDrift).not.toHaveBeenCalled();
    expect(h.auditRows).toHaveLength(1);
    expect(h.auditRows[0]?.actionType).toBe('cron.config_drift_check.completed');
    expect(h.auditRows[0]?.payloadJson.outcome).toBe('nothing_pinned');
    expect(h.auditRows[0]?.payloadJson.unpinnedAgentIds).toEqual([399, 512]);
    expect(h.sendCalls).toEqual([]);
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      'config_drift_check.unpinned_agents',
      expect.objectContaining({ unpinned_agent_ids: [399, 512] })
    );
  });

  it('all-green → one completed audit row, NO email, NO capture', async () => {
    const h = harness();
    await runConfigDriftCheckImpl(h.deps);
    expect(h.auditRows).toHaveLength(1);
    expect(h.auditRows[0]?.actionType).toBe('cron.config_drift_check.completed');
    expect(h.auditRows[0]?.payloadJson.outcome).toBe('all_green');
    expect(h.sendCalls).toEqual([]);
    expect(h.captureCalls).toEqual([]);
  });

  it('drift → exactly ONE email + ONE capture + ONE drift_detected audit row', async () => {
    const findings = [finding(), finding({ kind: 'prompt_detached', detail: 'prompt 700 gone' })];
    const h = harness({ checkDrift: async () => driftReport(findings) });
    await runConfigDriftCheckImpl(h.deps);

    expect(h.sendCalls).toHaveLength(1);
    expect(h.sendCalls[0]?.to).toBe('alerts@example.com');
    expect(String(h.sendCalls[0]?.subject)).toContain('2 findings');
    expect(String(h.sendCalls[0]?.idempotencyKey)).toMatch(/^config_drift_alert:/);

    expect(h.captureCalls).toHaveLength(1);

    expect(h.auditRows).toHaveLength(1);
    const row = h.auditRows[0]!;
    expect(row.actionType).toBe('cron.config_drift_check.drift_detected');
    expect(row.payloadJson.totalDriftFindings).toBe(2);
    expect(row.payloadJson.emailOk).toBe(true);

    // No secrets in the payload (KEY-MATERIAL-LOGGING-STYLE defense).
    const serialized = JSON.stringify(row.payloadJson).toLowerCase();
    expect(serialized).not.toContain('bearer');
    expect(serialized).not.toContain('token');
    expect(serialized).not.toContain('secret');
  });

  it('unreadable-only findings are reachability noise: no email, all_green row carries them', async () => {
    const h = harness({
      checkDrift: async () =>
        driftReport([
          finding({
            kind: 'agent_unreadable',
            detail: 'read_agent_blueprint(399) returned no usable config',
          }),
          finding({
            kind: 'prompt_unreadable',
            detail: 'read_single_prompt(700) returned no body',
          }),
        ]),
    });
    await runConfigDriftCheckImpl(h.deps);
    expect(h.sendCalls).toEqual([]);
    expect(h.captureCalls).toEqual([]);
    expect(h.auditRows).toHaveLength(1);
    expect(h.auditRows[0]?.actionType).toBe('cron.config_drift_check.completed');
    expect(h.auditRows[0]?.payloadJson.outcome).toBe('all_green');
    expect((h.auditRows[0]?.payloadJson.unreadableFindings as unknown[]).length).toBe(2);
  });

  it('email provider dormant (misconfigured) → drift row still written, emailOk false', async () => {
    const h = harness({
      checkDrift: async () => driftReport([finding()]),
      send: async () => ({
        ok: false,
        provider: 'gmail',
        kind: 'misconfigured',
        reason: 'no transporter',
      }),
    });
    await runConfigDriftCheckImpl(h.deps);
    expect(h.auditRows).toHaveLength(1);
    expect(h.auditRows[0]?.actionType).toBe('cron.config_drift_check.drift_detected');
    expect(h.auditRows[0]?.payloadJson.emailOk).toBe(false);
    expect(h.auditRows[0]?.payloadJson.emailKind).toBe('misconfigured');
  });

  it('no recipient configured → Sentry + audit only (no send attempted)', async () => {
    const send = vi.fn();
    const h = harness({
      checkDrift: async () => driftReport([finding()]),
      env: { ENABLE_CONFIG_DRIFT_CHECK: '1' },
      send: send as unknown as ConfigDriftCheckDeps['send'],
    });
    await runConfigDriftCheckImpl(h.deps);
    expect(send).not.toHaveBeenCalled();
    expect(h.captureCalls).toHaveLength(1);
    expect(h.auditRows[0]?.payloadJson.emailKind).toBe('no_recipient');
  });

  it('a throwing send is caught: drift row records send-failed, never throws', async () => {
    const h = harness({
      checkDrift: async () => driftReport([finding()]),
      send: async () => {
        throw new Error('smtp exploded');
      },
    });
    await expect(runConfigDriftCheckImpl(h.deps)).resolves.toBeUndefined();
    expect(h.auditRows[0]?.payloadJson.emailKind).toBe('send-failed');
  });

  it('a throwing drift detector degrades to an all-green empty report (never throws)', async () => {
    const h = harness({
      checkDrift: async () => {
        throw new Error('reader blew up');
      },
    });
    await expect(runConfigDriftCheckImpl(h.deps)).resolves.toBeUndefined();
    expect(h.auditRows).toHaveLength(1);
    expect(h.auditRows[0]?.actionType).toBe('cron.config_drift_check.completed');
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'config_drift_check.check_threw',
      expect.anything()
    );
  });

  it('a throwing listActiveAgentIds is tolerated (unpinned detection degrades)', async () => {
    const h = harness({
      listActiveAgentIds: async () => {
        throw new Error('db down');
      },
    });
    await expect(runConfigDriftCheckImpl(h.deps)).resolves.toBeUndefined();
    expect(h.auditRows[0]?.payloadJson.unpinnedAgentIds).toEqual([]);
  });
});
