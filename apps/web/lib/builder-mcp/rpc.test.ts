/**
 * apps/web/lib/builder-mcp/rpc.test.ts
 *
 * Builder MCP dispatch + tools with fake deps. LOAD-BEARING pins:
 *   - every tools/call writes ONE builder_mcp.tool_call audit row under the
 *     caller, with argument NAMES only (never values)
 *   - cron_run_now keeps the admin page's high-blast-radius confirm rule
 *   - agent_chat ledgers every run to the builder, and withholds a reply
 *     that broke the hard spend ceiling
 *   - write tools are not marked read-only
 */

import { describe, expect, it, vi } from 'vitest';

import type { ScheduledCronJobMeta } from '@client/shared';
import { findWorkflowPackage, runWorkflowTests } from '@client/workflows';

import type { AgentProvider } from '@client/shared';
import type { BuilderMcpCaller } from './authenticate';
import { dispatchBuilderRpc } from './rpc';
import { BUILDER_TOOL_SPECS, type BuilderToolDeps } from './tools';

const CALLER: BuilderMcpCaller = {
  keyId: 4,
  userId: 9,
  email: 'sam@client.test',
  role: 'builder',
};

function cron(name: string, blast: 'none' | 'low' | 'high'): ScheduledCronJobMeta {
  return {
    name,
    schedule: '0 6 * * *',
    timezone: 'America/New_York',
    triggerNowBlastRadius: blast,
    description: `${name} cron`,
  } as unknown as ScheduledCronJobMeta;
}

function agents(over: Partial<AgentProvider> = {}): AgentProvider {
  return {
    name: 'devjock',
    isConfigured: () => true,
    listAgents: async () => [
      { id: 399, name: 'ops', description: null, category: 'agent', active: true },
    ],
    readAgent: async () => ({ model: 'm' }),
    chat: async () => ({
      conversationId: 'c-1',
      text: 'hello',
      model: 'sonnet',
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.01,
      usageSource: 'devjock_billing',
    }),
    ...over,
  };
}

function deps(over: Partial<BuilderToolDeps> = {}): BuilderToolDeps {
  return {
    listWorkflows: async () => [
      {
        href: '/admin/invoice-check',
        label: 'Invoice check',
        description: '',
        departments: ['accounting'],
        package: null,
      },
    ],
    runWorkflowTests: () => null,
    feedbackWorkflowKeys: () => ['invoice-check'],
    listFeedback: vi.fn(async () => ({ summary: [], items: [] })),
    requestPromotion: vi.fn(async () => ({
      ok: true as const,
      pendingActionId: 41,
      testSummary: '2 passed, 0 failed, 0 production cases',
    })),
    demoteWorkflow: vi.fn(async () => ({
      ok: true as const,
      revokedStage: 'production',
      revokedVersion: '1.0.0',
    })),
    listCrons: async () => [],
    findCron: (name) =>
      name === 'daily-health-rollup'
        ? cron(name, 'high')
        : name === 'cleanup-tokens'
          ? cron(name, 'none')
          : null,
    triggerCron: vi.fn(async () => ({ kind: 'ok' as const, durationMs: 12, lockAcquired: true })),
    getCronOverride: vi.fn(async () => null),
    saveCronOverride: vi.fn(async () => undefined),
    clearCronOverride: vi.fn(async () => true),
    agents: agents(),
    ceilingFor: () => ({
      hardCapUsd: '1.00',
      softWarnUsd: null,
      timeoutMs: null,
      source: 'builtin_default' as const,
    }),
    ledgerAgentRun: vi.fn(async () => 77),
    audit: vi.fn(async () => undefined),
    now: () => new Date('2026-10-28T12:00:00Z'),
    ...over,
  };
}

function call(name: string, args: Record<string, unknown> = {}) {
  return { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
}

function text(env: unknown): Record<string, unknown> {
  const r = (env as { result: { content: Array<{ text: string }> } }).result;
  return JSON.parse(r.content[0]!.text) as Record<string, unknown>;
}

describe('protocol', () => {
  it('initialize + tools/list answer without auditing', async () => {
    const d = deps();
    const init = await dispatchBuilderRpc(
      { jsonrpc: '2.0', id: 1, method: 'initialize' },
      CALLER,
      d
    );
    expect(init).toMatchObject({ result: { serverInfo: { name: 'client-portal-builder' } } });
    const list = await dispatchBuilderRpc(
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      CALLER,
      d
    );
    expect((list as { result: { tools: unknown[] } }).result.tools).toHaveLength(
      BUILDER_TOOL_SPECS.length
    );
    expect(d.audit).not.toHaveBeenCalled();
  });

  it('marks exactly the write tools as not read-only', () => {
    const writes = BUILDER_TOOL_SPECS.filter((s) => !s.annotations.readOnlyHint).map((s) => s.name);
    expect(writes.sort()).toEqual([
      'agent_chat',
      'cron_pause',
      'cron_reschedule',
      'cron_reset',
      'cron_resume',
      'cron_run_now',
      'workflow_demote',
      'workflow_promote',
    ]);
  });

  it('feedback_list is read-only', () => {
    expect(
      BUILDER_TOOL_SPECS.find((s) => s.name === 'feedback_list')?.annotations.readOnlyHint
    ).toBe(true);
  });

  it('rejects a bad envelope and unknown methods', async () => {
    expect(await dispatchBuilderRpc({ id: 1, method: 'x' }, CALLER, deps())).toMatchObject({
      error: { code: -32600 },
    });
    expect(
      await dispatchBuilderRpc({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, CALLER, deps())
    ).toMatchObject({ error: { code: -32601 } });
  });
});

describe('per-call audit', () => {
  it('writes one row per tools/call, under the caller, with argument names only', async () => {
    const d = deps();
    await dispatchBuilderRpc(
      call('agent_chat', { agent_id: 399, message: 'margin for ACME invoices' }),
      CALLER,
      d
    );
    expect(d.audit).toHaveBeenCalledTimes(1);
    const entry = (d.audit as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(entry).toMatchObject({
      actionType: 'builder_mcp.tool_call',
      actorUserId: 9,
      payload: { tool: 'agent_chat', keyId: 4, argNames: ['agent_id', 'message'], outcome: 'ok' },
    });
    expect(JSON.stringify(entry)).not.toContain('ACME');
  });

  it('audits unknown tools too', async () => {
    const d = deps();
    const env = await dispatchBuilderRpc(call('drop_tables'), CALLER, d);
    expect(env).toMatchObject({ error: { code: -32601 } });
    expect(d.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ tool: 'drop_tables', outcome: 'rpc_error' }),
      })
    );
  });
});

describe('cron_run_now', () => {
  it('runs a low-blast cron and audits the trigger', async () => {
    const d = deps();
    const env = await dispatchBuilderRpc(
      call('cron_run_now', { name: 'cleanup-tokens' }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({ ok: true, cronName: 'cleanup-tokens' });
    expect(d.triggerCron).toHaveBeenCalledWith('cleanup-tokens');
    expect(d.audit).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'builder_mcp.cron.trigger-now.ok', actorUserId: 9 })
    );
  });

  it('refuses a high-blast cron without the typed confirmation', async () => {
    const d = deps();
    const env = await dispatchBuilderRpc(
      call('cron_run_now', { name: 'daily-health-rollup' }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({ error: 'confirmation_required' });
    expect(d.triggerCron).not.toHaveBeenCalled();
  });

  it('runs a high-blast cron when confirm matches', async () => {
    const d = deps();
    await dispatchBuilderRpc(
      call('cron_run_now', {
        name: 'daily-health-rollup',
        confirm: ' DAILY-HEALTH-ROLLUP ',
      }),
      CALLER,
      d
    );
    expect(d.triggerCron).toHaveBeenCalled();
  });

  it('reports a held lock without running', async () => {
    const d = deps({
      triggerCron: vi.fn(async () => ({ kind: 'lock_held' as const, secondsRemaining: 30 })),
    });
    const env = await dispatchBuilderRpc(
      call('cron_run_now', { name: 'cleanup-tokens' }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({ error: 'locked' });
  });

  it('rejects unknown crons as invalid params', async () => {
    const env = await dispatchBuilderRpc(call('cron_run_now', { name: 'nope' }), CALLER, deps());
    expect(env).toMatchObject({ error: { code: -32602 } });
  });
});

describe('agents', () => {
  it('lists agents through the provider', async () => {
    const env = await dispatchBuilderRpc(call('agents_list'), CALLER, deps());
    expect(text(env)).toMatchObject({ provider: 'devjock', agents: [{ id: 399 }] });
  });

  it('says so when the provider is not configured', async () => {
    const env = await dispatchBuilderRpc(
      call('agents_list'),
      CALLER,
      deps({ agents: agents({ isConfigured: () => false }) })
    );
    expect(text(env)).toMatchObject({ error: 'agent_provider_not_configured' });
  });

  it('agent_chat ledgers the run to the builder and returns the conversation id', async () => {
    const d = deps();
    const env = await dispatchBuilderRpc(
      call('agent_chat', { agent_id: 399, message: 'hi' }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({
      reply: 'hello',
      conversationId: 'c-1',
      agentInvocationId: 77,
    });
    expect(d.ledgerAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({
        parent: { kind: 'user', userId: 9 },
        agentSlug: 'builder-agent-399',
        errorMessage: null,
      })
    );
  });

  it('agent_chat withholds a reply that broke the hard spend ceiling', async () => {
    const d = deps({
      agents: agents({
        chat: async () => ({
          conversationId: 'c-2',
          text: 'expensive secret',
          model: 'opus',
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 5,
          usageSource: 'devjock_billing',
        }),
      }),
    });
    const env = await dispatchBuilderRpc(
      call('agent_chat', { agent_id: 399, message: 'hi' }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({ error: 'spend_ceiling_exceeded' });
    expect(JSON.stringify(env)).not.toContain('expensive secret');
    expect(d.ledgerAgentRun).toHaveBeenCalledWith(expect.objectContaining({ outputText: null }));
  });

  it('agent_chat ledgers a failed call', async () => {
    const d = deps({
      agents: agents({
        chat: async () => {
          throw new Error('timeout');
        },
      }),
    });
    const env = await dispatchBuilderRpc(
      call('agent_chat', { agent_id: 399, message: 'hi' }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({ error: 'agent_call_failed', detail: 'timeout' });
    expect(d.ledgerAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: 'timeout' })
    );
  });
});

describe('cron overrides (C2)', () => {
  it('pauses a cron: saves enabled=false with the reason and audits before/after', async () => {
    const d = deps();
    const env = await dispatchBuilderRpc(
      call('cron_pause', { name: 'cleanup-tokens', reason: 'noisy during migration' }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({ ok: true, change: 'paused', effective: { enabled: false } });
    expect(d.saveCronOverride).toHaveBeenCalledWith(
      expect.objectContaining({
        cronName: 'cleanup-tokens',
        enabled: false,
        schedule: null,
        reason: 'noisy during migration',
        updatedByUserId: 9,
      })
    );
    expect(d.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'builder_mcp.cron.override.paused',
        payload: expect.objectContaining({
          before: { enabled: true, schedule: null, timezone: null },
        }),
      })
    );
  });

  it('resuming a cron that only had a pause deletes the override (back to code)', async () => {
    const d = deps({
      getCronOverride: vi.fn(async () => ({
        cronName: 'cleanup-tokens',
        enabled: false,
        schedule: null,
        timezone: null,
        reason: 'x',
        updatedByUserId: 9,
        updatedAt: new Date(),
      })),
    });
    await dispatchBuilderRpc(
      call('cron_resume', { name: 'cleanup-tokens', reason: 'migration done' }),
      CALLER,
      d
    );
    expect(d.clearCronOverride).toHaveBeenCalledWith('cleanup-tokens');
    expect(d.saveCronOverride).not.toHaveBeenCalled();
  });

  it('resuming keeps an existing schedule override', async () => {
    const d = deps({
      getCronOverride: vi.fn(async () => ({
        cronName: 'cleanup-tokens',
        enabled: false,
        schedule: '30 7 * * *',
        timezone: null,
        reason: 'x',
        updatedByUserId: 9,
        updatedAt: new Date(),
      })),
    });
    await dispatchBuilderRpc(
      call('cron_resume', { name: 'cleanup-tokens', reason: 'back on' }),
      CALLER,
      d
    );
    expect(d.saveCronOverride).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, schedule: '30 7 * * *' })
    );
  });

  it('reschedules with a valid expression', async () => {
    const d = deps();
    const env = await dispatchBuilderRpc(
      call('cron_reschedule', {
        name: 'cleanup-tokens',
        schedule: '15 4 * * *',
        reason: 'quieter hour',
      }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({ ok: true, effective: { schedule: '15 4 * * *' } });
    expect(d.saveCronOverride).toHaveBeenCalledWith(
      expect.objectContaining({ schedule: '15 4 * * *', timezone: null, enabled: true })
    );
  });

  it.each([
    ['too frequent', '*/2 * * * *'],
    ['a burst inside one hour', '* 9 * * *'],
    ['six fields', '0 0 6 * * *'],
    ['garbage', 'every morning'],
  ])('rejects a schedule that is %s', async (_label, schedule) => {
    const d = deps();
    const env = await dispatchBuilderRpc(
      call('cron_reschedule', { name: 'cleanup-tokens', schedule, reason: 'testing limits' }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({ error: 'invalid_schedule' });
    expect(d.saveCronOverride).not.toHaveBeenCalled();
  });

  it('rejects an unknown timezone', async () => {
    const env = await dispatchBuilderRpc(
      call('cron_reschedule', {
        name: 'cleanup-tokens',
        schedule: '0 6 * * *',
        timezone: 'Mars/Olympus',
        reason: 'testing tz',
      }),
      CALLER,
      deps()
    );
    expect(text(env)).toMatchObject({ error: 'invalid_schedule' });
  });

  it('requires a reason', async () => {
    const env = await dispatchBuilderRpc(
      call('cron_pause', { name: 'cleanup-tokens' }),
      CALLER,
      deps()
    );
    expect(env).toMatchObject({ error: { code: -32602 } });
  });

  it('requires the typed confirmation for any change to a high-blast-radius cron', async () => {
    const d = deps();
    const env = await dispatchBuilderRpc(
      call('cron_pause', { name: 'daily-health-rollup', reason: 'digest broken' }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({ error: 'confirmation_required' });
    expect(d.saveCronOverride).not.toHaveBeenCalled();
  });

  it('refuses crons that are not defined in code', async () => {
    const env = await dispatchBuilderRpc(
      call('cron_reschedule', { name: 'my-new-cron', schedule: '0 6 * * *', reason: 'new job' }),
      CALLER,
      deps()
    );
    expect(env).toMatchObject({ error: { code: -32602 } });
  });

  it('reset clears the override', async () => {
    const d = deps();
    const env = await dispatchBuilderRpc(
      call('cron_reset', { name: 'cleanup-tokens', reason: 'back to code' }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({ ok: true, change: 'reset', effective: { enabled: true } });
    expect(d.clearCronOverride).toHaveBeenCalledWith('cleanup-tokens');
  });
});

describe('workflow packages (D1)', () => {
  const realRunner = (key: string) => {
    const pkg = findWorkflowPackage(key);
    return pkg ? runWorkflowTests(pkg) : null;
  };

  it("workflow_tests_run runs the package's frozen cases on the deployed code", async () => {
    const env = await dispatchBuilderRpc(
      call('workflow_tests_run', { key: 'invoice-check' }),
      CALLER,
      deps({ runWorkflowTests: realRunner })
    );
    const report = text(env);
    expect(report).toMatchObject({ key: 'invoice-check', failed: 0 });
    expect(report.passed).toBeGreaterThanOrEqual(2);
    expect((env as { result: { isError: boolean } }).result.isError).toBe(false);
  });

  it('workflow_tests_run flags a failing report as a tool error', async () => {
    const env = await dispatchBuilderRpc(
      call('workflow_tests_run', { key: 'x' }),
      CALLER,
      deps({
        runWorkflowTests: () => ({
          key: 'x',
          version: '1.0.0',
          stage: 'validation',
          passed: 0,
          failed: 1,
          productionCases: 0,
          results: [],
        }),
      })
    );
    expect((env as { result: { isError: boolean } }).result.isError).toBe(true);
  });

  it('workflow_tests_run rejects an unknown package', async () => {
    const env = await dispatchBuilderRpc(
      call('workflow_tests_run', { key: 'nope' }),
      CALLER,
      deps({ runWorkflowTests: realRunner })
    );
    expect(env).toMatchObject({ error: { code: -32602 } });
  });
});

describe('workflow promotion (D3)', () => {
  it('workflow_promote records a held request and tells the builder who must approve', async () => {
    const d = deps();
    const env = await dispatchBuilderRpc(
      call('workflow_promote', {
        key: 'invoice-check',
        to_stage: 'validation',
        reason: 'ready for ops review',
      }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({ ok: true, pendingActionId: 41 });
    expect(d.requestPromotion).toHaveBeenCalledWith({
      key: 'invoice-check',
      toStage: 'validation',
      reason: 'ready for ops review',
      proposerUserId: 9,
    });
    expect(d.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'builder_mcp.workflow.promote_requested',
        actorUserId: 9,
      })
    );
  });

  it('workflow_promote surfaces a refusal (not ready / failing cases) as a tool error', async () => {
    const d = deps({
      requestPromotion: vi.fn(async () => ({
        ok: false as const,
        message: 'only ready for "validation"',
      })),
    });
    const env = await dispatchBuilderRpc(
      call('workflow_promote', {
        key: 'invoice-check',
        to_stage: 'production',
        reason: 'go live now',
      }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({ error: 'promotion_refused' });
  });

  it('workflow_promote requires a reason', async () => {
    const env = await dispatchBuilderRpc(
      call('workflow_promote', { key: 'invoice-check', to_stage: 'validation' }),
      CALLER,
      deps()
    );
    expect(env).toMatchObject({ error: { code: -32602 } });
  });

  it('workflow_demote revokes the live release immediately and audits it', async () => {
    const d = deps();
    const env = await dispatchBuilderRpc(
      call('workflow_demote', { key: 'invoice-check', reason: 'wrong totals reported' }),
      CALLER,
      d
    );
    expect(text(env)).toMatchObject({
      ok: true,
      revoked: { stage: 'production', version: '1.0.0' },
    });
    expect(d.audit).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'builder_mcp.workflow.demoted' })
    );
  });
});
