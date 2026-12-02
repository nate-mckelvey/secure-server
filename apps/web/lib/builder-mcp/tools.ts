/**
 * apps/web/lib/builder-mcp/tools.ts
 *
 * The builder MCP tool set. Every tool runs AS the authenticated
 * builder: the route resolves the caller from their personal key, passes it
 * here, and writes one audit_log row per call.
 *
 * Read tools carry `annotations.readOnlyHint: true`. The writes are narrow:
 *   - cron_run_now: the same blast-radius type-to-confirm rule and the same
 *     Redis lock as /admin/scheduler-crons "Trigger now".
 *   - cron_pause / cron_resume / cron_reschedule / cron_reset (C2): runtime
 *     overrides of crons that already exist in code (new crons are a PR).
 *     Every change needs a reason; high-blast-radius crons also need
 *     confirm = the cron name; schedules may not run more often than every
 *     5 minutes. The scheduler applies a change within 60s.
 *   - workflow_promote (D3) only REQUESTS a promotion: a held approvals-queue
 *     row that a different person (founder, admin, or the workflow's process
 *     owner) must sign off before the workflow goes live. workflow_demote
 *     takes a workflow out of live use at once — narrowing access needs no
 *     second signature.
 *   - workflow_tests_run (D1) is read-only: it runs a package's frozen
 *     cases. Workflows themselves change only in git.
 *   - agent_chat: a DevJock conversation, cost-ledgered to the builder in
 *     agent_invocations and bounded by the spend ceiling, like /chat.
 *
 * Collaborators are injected (BuilderToolDeps) so handlers are unit-tested
 * without a DB, Redis, or DevJock.
 */

import {
  ledgeredAgentCall,
  type AgentInvocationLedgerRow,
  type AgentProvider,
  type CronOverrideInput,
  type ResolvedSpendCeiling,
  type ScheduledCronJobMeta,
} from '@client/shared';
import type { WorkflowManifest, WorkflowTestReport } from '@client/workflows';

import {
  JSONRPC_INVALID_PARAMS,
  JSONRPC_METHOD_NOT_FOUND,
  positiveIntArg,
  requireString,
  type ToolCallResult,
} from '@/lib/mcp/types';

import type { BuilderMcpCaller } from './authenticate';
import { checkCronSchedule } from './cron-schedule';
import { typedConfirmMatches } from '@/lib/typed-confirm';

export type BuilderToolResult = ToolCallResult;

function json(payload: unknown, isError = false): BuilderToolResult {
  return {
    ok: true,
    result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError },
  };
}

function invalid(message: string): BuilderToolResult {
  return { ok: false, code: JSONRPC_INVALID_PARAMS, message };
}

// ---------------------------------------------------------------------------
// Specs (tools/list)
// ---------------------------------------------------------------------------

export interface BuilderToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint: boolean };
}

const NO_ARGS = { type: 'object', properties: {}, additionalProperties: false };

export const BUILDER_TOOL_SPECS: readonly BuilderToolSpec[] = [
  {
    name: 'whoami',
    description: 'Who this key belongs to: user id, email, role, key id.',
    inputSchema: NO_ARGS,
    annotations: { readOnlyHint: true },
  },
  {
    name: 'workflows_list',
    description:
      'Every workflow with the departments that see it and, for packaged workflows, its manifest: stage, version, owners, data sources and sensitivity, frozen case counts. Workflows are authored in git (packages/workflows/definitions/<key>/); change them by PR.',
    inputSchema: NO_ARGS,
    annotations: { readOnlyHint: true },
  },
  {
    name: 'workflow_promote',
    description:
      "Request that a workflow go LIVE at a stage (validation = its process owner can use it; production = its departments can). Refused unless the deployed package is ready for that stage and every frozen case passes now. Creates a request in /admin/approvals that someone else — a founder, an admin, or the workflow's process owner — must approve.",
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        to_stage: { type: 'string', enum: ['validation', 'production'] },
        reason: { type: 'string', minLength: 5, maxLength: 500 },
      },
      required: ['key', 'to_stage', 'reason'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'workflow_demote',
    description:
      'Take a workflow out of live use immediately by revoking its newest signed-off release (it falls back to the previous one, or to builders/admins only). Use when a live workflow is giving wrong answers.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        reason: { type: 'string', minLength: 5, maxLength: 500 },
      },
      required: ['key', 'reason'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'feedback_list',
    description:
      'Feedback from the workflow pages (ratings, comments, suggestions) with per-workflow counts — the review queue, for builders. Triage happens in /admin/workflow-feedback by the initiative owner.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow: { type: 'string', description: 'Workflow key; omit for all.' },
        status: { type: 'string', enum: ['new', 'triaged', 'all'] },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'workflow_tests_run',
    description:
      "Run a packaged workflow's frozen test cases against the code deployed on this server. Figures are checked exactly; each failure names the key that differed.",
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Workflow key from workflows_list.' } },
      required: ['key'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'crons_list',
    description:
      'Every scheduled cron: schedule, timezone, blast radius, health, next tick, and its most recent run.',
    inputSchema: NO_ARGS,
    annotations: { readOnlyHint: true },
  },
  {
    name: 'cron_run_now',
    description:
      'Run one cron immediately (same lock as the scheduler, so it never doubles a running tick). High-blast-radius crons require confirm = the cron name.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Cron name from crons_list.' },
        confirm: {
          type: 'string',
          description: 'Required for high-blast-radius crons: type the cron name again.',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'cron_pause',
    description:
      'Pause a cron: the scheduler stops ticking it within 60s. It stays paused until cron_resume or cron_reset. cron_run_now still works on a paused cron.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Cron name from crons_list.' },
        reason: {
          type: 'string',
          minLength: 5,
          maxLength: 500,
          description: 'Why — recorded with the change and in the audit log.',
        },
        confirm: {
          type: 'string',
          description: 'Required for high-blast-radius crons: type the cron name again.',
        },
      },
      required: ['name', 'reason'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'cron_resume',
    description: 'Resume a paused cron (any schedule override is kept).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Cron name from crons_list.' },
        reason: {
          type: 'string',
          minLength: 5,
          maxLength: 500,
          description: 'Why — recorded with the change and in the audit log.',
        },
        confirm: {
          type: 'string',
          description: 'Required for high-blast-radius crons: type the cron name again.',
        },
      },
      required: ['name', 'reason'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'cron_reschedule',
    description:
      'Change when a cron runs (5-field cron expression; no more often than every 5 minutes). Applied by the scheduler within 60s. cron_reset restores the schedule defined in code.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Cron name from crons_list.' },
        reason: {
          type: 'string',
          minLength: 5,
          maxLength: 500,
          description: 'Why — recorded with the change and in the audit log.',
        },
        confirm: {
          type: 'string',
          description: 'Required for high-blast-radius crons: type the cron name again.',
        },
        schedule: { type: 'string', description: 'e.g. "30 6 * * 1-5"' },
        timezone: {
          type: 'string',
          description: 'IANA timezone, e.g. "America/New_York". Omit to keep the current one.',
        },
      },
      required: ['name', 'schedule', 'reason'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'cron_reset',
    description:
      'Remove every runtime change to a cron (pause and schedule) so it runs exactly as defined in code.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Cron name from crons_list.' },
        reason: {
          type: 'string',
          minLength: 5,
          maxLength: 500,
          description: 'Why — recorded with the change and in the audit log.',
        },
        confirm: {
          type: 'string',
          description: 'Required for high-blast-radius crons: type the cron name again.',
        },
      },
      required: ['name', 'reason'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'agents_list',
    description: "List the AI agents in this portal's agent workspace.",
    inputSchema: NO_ARGS,
    annotations: { readOnlyHint: true },
  },
  {
    name: 'agent_read',
    description: "One agent's live configuration: model, prompts, attached tools.",
    inputSchema: {
      type: 'object',
      properties: { agent_id: { type: 'integer', minimum: 1 } },
      required: ['agent_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'agent_chat',
    description:
      'Send a message to an agent. Pass conversation_id from a previous reply to continue that conversation. Every call is cost-ledgered to you and bounded by the spend ceiling.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'integer', minimum: 1 },
        message: { type: 'string', maxLength: 8000 },
        conversation_id: { type: 'string' },
      },
      required: ['agent_id', 'message'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
];

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

export interface WorkflowListing {
  href: string;
  label: string;
  description: string;
  departments: readonly string[];
  /** The git-authored package, when this workflow has one. */
  package: {
    key: string;
    manifest: WorkflowManifest;
    /** Signed-off live stage (workflow_releases); null = not live for members yet. */
    liveStage: string | null;
    cases: { total: number; production: number; synthetic: number };
  } | null;
}

export interface CronListing {
  name: string;
  schedule: string;
  timezone: string;
  blastRadius: string;
  description: string;
  health: string;
  enabled: boolean;
  codeSchedule: string;
  override: { reason: string; updatedAt: string; updatedByUserId: number | null } | null;
  nextTickUtc: string | null;
  lastRun: { at: string; actionType: string; outcome: string } | null;
}

export type CronTriggerOutcome =
  | { kind: 'ok'; durationMs: number; lockAcquired: boolean }
  | { kind: 'lock_held'; secondsRemaining: number | null }
  | { kind: 'handler_threw'; durationMs: number; message: string };

export interface BuilderToolDeps {
  listWorkflows: () => Promise<WorkflowListing[]>;
  requestPromotion: (opts: {
    key: string;
    toStage: string;
    reason: string;
    proposerUserId: number;
  }) => Promise<
    { ok: true; pendingActionId: number; testSummary: string } | { ok: false; message: string }
  >;
  demoteWorkflow: (opts: {
    key: string;
    reason: string;
    userId: number;
    now: Date;
  }) => Promise<
    { ok: true; revokedStage: string; revokedVersion: string } | { ok: false; message: string }
  >;
  listCrons: () => Promise<CronListing[]>;
  findCron: (name: string) => ScheduledCronJobMeta | null;
  triggerCron: (name: string) => Promise<CronTriggerOutcome>;
  runWorkflowTests: (key: string) => WorkflowTestReport | null;
  listFeedback: (opts: {
    workflowKeys: string[];
    status: 'new' | 'triaged' | undefined;
    limit: number;
  }) => Promise<{ summary: unknown[]; items: unknown[] }>;
  feedbackWorkflowKeys: () => string[];
  getCronOverride: (name: string) => Promise<CronOverrideInput | null>;
  saveCronOverride: (row: {
    cronName: string;
    enabled: boolean;
    schedule: string | null;
    timezone: string | null;
    reason: string;
    updatedByUserId: number;
    now: Date;
  }) => Promise<void>;
  clearCronOverride: (name: string) => Promise<boolean>;
  agents: AgentProvider;
  ceilingFor: (agentSlug: string) => ResolvedSpendCeiling;
  /** Writes one agent_invocations row; may throw (reported, never fatal). */
  ledgerAgentRun: (row: AgentInvocationLedgerRow) => Promise<number | null>;
  audit: (entry: {
    actionType: string;
    actorUserId: number;
    payload: Record<string, unknown>;
    auditReason: string;
  }) => Promise<void>;
  now: () => Date;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

type Handler = (
  args: Record<string, unknown>,
  caller: BuilderMcpCaller,
  deps: BuilderToolDeps
) => Promise<BuilderToolResult>;

const HANDLERS: Record<string, Handler> = {
  async whoami(_args, caller) {
    return json({
      userId: caller.userId,
      email: caller.email,
      role: caller.role,
      keyId: caller.keyId,
    });
  },

  async workflows_list(_args, _caller, deps) {
    return json({ workflows: await deps.listWorkflows() });
  },

  async workflow_promote(args, caller, deps) {
    const key = requireString(args.key, 100);
    const toStage = requireString(args.to_stage, 20);
    const reason = requireString(args.reason, 500);
    if (!key || !toStage) return invalid('key and to_stage are required');
    if (!reason || reason.length < 5) return invalid('reason is required (5-500 characters)');
    const out = await deps.requestPromotion({
      key,
      toStage,
      reason,
      proposerUserId: caller.userId,
    });
    if (!out.ok) return json({ error: 'promotion_refused', detail: out.message }, true);
    await deps.audit({
      actionType: 'builder_mcp.workflow.promote_requested',
      actorUserId: caller.userId,
      payload: {
        workflowKey: key,
        toStage,
        pendingActionId: out.pendingActionId,
        keyId: caller.keyId,
      },
      auditReason: `Builder (${caller.email}) requested ${key} go live at ${toStage}: ${reason}`,
    });
    return json({
      ok: true,
      pendingActionId: out.pendingActionId,
      tests: out.testSummary,
      next: "A founder, an admin, or the workflow's process owner (not you) must approve it at /admin/approvals. It goes live the moment they do.",
    });
  },

  async workflow_demote(args, caller, deps) {
    const key = requireString(args.key, 100);
    const reason = requireString(args.reason, 500);
    if (!key) return invalid('key is required');
    if (!reason || reason.length < 5) return invalid('reason is required (5-500 characters)');
    const out = await deps.demoteWorkflow({ key, reason, userId: caller.userId, now: deps.now() });
    if (!out.ok) return json({ error: 'demote_failed', detail: out.message }, true);
    await deps.audit({
      actionType: 'builder_mcp.workflow.demoted',
      actorUserId: caller.userId,
      payload: {
        workflowKey: key,
        revokedStage: out.revokedStage,
        revokedVersion: out.revokedVersion,
        keyId: caller.keyId,
      },
      auditReason: `Builder (${caller.email}) demoted ${key} (revoked its ${out.revokedStage} release): ${reason}`,
    });
    return json({
      ok: true,
      workflowKey: key,
      revoked: { stage: out.revokedStage, version: out.revokedVersion },
    });
  },

  async feedback_list(args, _caller, deps) {
    const all = deps.feedbackWorkflowKeys();
    const workflow = requireString(args.workflow, 100);
    if (workflow && !all.includes(workflow)) return invalid(`unknown workflow "${workflow}"`);
    const status =
      args.status === 'triaged' ? 'triaged' : args.status === 'all' ? undefined : 'new';
    const limit = positiveIntArg(args.limit) ?? 50;
    const out = await deps.listFeedback({
      workflowKeys: workflow ? [workflow] : all,
      status,
      limit: Math.min(limit, 200),
    });
    return json(out);
  },

  async workflow_tests_run(args, _caller, deps) {
    const key = requireString(args.key, 100);
    if (!key) return invalid('key is required');
    const report = deps.runWorkflowTests(key);
    if (!report) return invalid(`no workflow package "${key}" (see workflows_list)`);
    return json(report, report.failed > 0);
  },

  async crons_list(_args, _caller, deps) {
    return json({ crons: await deps.listCrons() });
  },

  async cron_run_now(args, caller, deps) {
    const name = requireString(args.name, 100);
    if (!name) return invalid('name is required');
    const meta = deps.findCron(name);
    if (!meta) return invalid(`unknown cron: ${name}`);

    if (meta.triggerNowBlastRadius === 'high') {
      if (!typedConfirmMatches(args.confirm, name, { caseInsensitive: true })) {
        return json(
          {
            error: 'confirmation_required',
            detail: `'${name}' has a high blast radius. Re-run with confirm: "${name}".`,
            blastRadius: meta.triggerNowBlastRadius,
            description: meta.description,
          },
          true
        );
      }
    }

    const outcome = await deps.triggerCron(name);
    const base = { cronName: name, blastRadius: meta.triggerNowBlastRadius, keyId: caller.keyId };

    if (outcome.kind === 'lock_held') {
      await deps.audit({
        actionType: 'builder_mcp.cron.trigger-now.rejected.lock_held',
        actorUserId: caller.userId,
        payload: { ...base, secondsRemaining: outcome.secondsRemaining },
        auditReason: `Builder (${caller.email}) trigger-now of ${name} refused: lock held`,
      });
      return json(
        {
          error: 'locked',
          detail: `'${name}' is already running (~${outcome.secondsRemaining ?? '?'}s left on the lock). Retry once it finishes.`,
        },
        true
      );
    }

    if (outcome.kind === 'handler_threw') {
      await deps.audit({
        actionType: 'builder_mcp.cron.trigger-now.failed',
        actorUserId: caller.userId,
        payload: { ...base, durationMs: outcome.durationMs },
        auditReason: `Builder (${caller.email}) trigger-now of ${name} FAILED in ${outcome.durationMs}ms`,
      });
      return json(
        { error: 'cron_failed', detail: outcome.message, durationMs: outcome.durationMs },
        true
      );
    }

    await deps.audit({
      actionType: 'builder_mcp.cron.trigger-now.ok',
      actorUserId: caller.userId,
      payload: { ...base, durationMs: outcome.durationMs, lockAcquired: outcome.lockAcquired },
      auditReason: `Builder (${caller.email}) triggered ${name} in ${outcome.durationMs}ms`,
    });
    return json({ ok: true, cronName: name, durationMs: outcome.durationMs });
  },

  cron_pause: (args, caller, deps) => changeCron('pause', args, caller, deps),
  cron_resume: (args, caller, deps) => changeCron('resume', args, caller, deps),
  cron_reschedule: (args, caller, deps) => changeCron('reschedule', args, caller, deps),
  cron_reset: (args, caller, deps) => changeCron('reset', args, caller, deps),

  async agents_list(_args, _caller, deps) {
    if (!deps.agents.isConfigured()) {
      return json({ error: 'agent_provider_not_configured', provider: deps.agents.name }, true);
    }
    const agents = await deps.agents.listAgents();
    if (agents === null) {
      return json({ error: 'agent_provider_unreachable', provider: deps.agents.name }, true);
    }
    return json({ provider: deps.agents.name, agents });
  },

  async agent_read(args, _caller, deps) {
    const agentId = positiveIntArg(args.agent_id);
    if (!agentId) return invalid('agent_id must be a positive integer');
    if (!deps.agents.isConfigured()) {
      return json({ error: 'agent_provider_not_configured', provider: deps.agents.name }, true);
    }
    const agent = await deps.agents.readAgent(agentId);
    if (agent === null) return json({ error: 'agent_unreadable', agentId }, true);
    return json({ provider: deps.agents.name, agentId, agent });
  },

  async agent_chat(args, caller, deps) {
    const agentId = positiveIntArg(args.agent_id);
    if (!agentId) return invalid('agent_id must be a positive integer');
    const message = requireString(args.message, 8000);
    if (!message) return invalid('message is required');
    const conversationId = requireString(args.conversation_id, 64);
    if (!deps.agents.isConfigured()) {
      return json({ error: 'agent_provider_not_configured', provider: deps.agents.name }, true);
    }

    const agentSlug = `builder-agent-${agentId}`;
    const outcome = await ledgeredAgentCall({
      provider: deps.agents,
      agentId,
      agentSlug,
      agentName: `Builder MCP → agent ${agentId}`,
      parent: { kind: 'user', userId: caller.userId },
      message,
      conversationId,
      title: `portal builder ${caller.email}`,
      ceiling: deps.ceilingFor(agentSlug),
      writeLedgerRow: deps.ledgerAgentRun,
      now: deps.now,
    });
    switch (outcome.kind) {
      case 'dormant':
        return json({ error: 'agent_provider_not_configured', provider: deps.agents.name }, true);
      case 'error':
        return json({ error: 'agent_call_failed', detail: outcome.errorMessage }, true);
      case 'ceiling_exceeded':
        return json(
          {
            error: 'spend_ceiling_exceeded',
            detail: `This run cost $${outcome.reply.costUsd.toFixed(4)}, over the $${outcome.ceiling.hardCapUsd} per-run ceiling. The reply was withheld.`,
            agentInvocationId: outcome.invocationId,
          },
          true
        );
      case 'ok':
        return json({
          reply: outcome.reply.text,
          conversationId: outcome.reply.conversationId,
          model: outcome.reply.model,
          costUsd: outcome.reply.costUsd,
          agentInvocationId: outcome.invocationId,
        });
    }
  },
};

type CronChange = 'pause' | 'resume' | 'reschedule' | 'reset';

const CHANGE_VERB: Record<CronChange, string> = {
  pause: 'paused',
  resume: 'resumed',
  reschedule: 'rescheduled',
  reset: 'reset',
};

interface CronState {
  enabled: boolean;
  schedule: string | null;
  timezone: string | null;
}

/**
 * Shared validation + persistence for the four cron override tools. Every
 * change needs a reason; a high-blast-radius cron also needs confirm = name.
 * An override that ends up identical to the code values is deleted, so the
 * table only ever holds real deviations.
 */
async function changeCron(
  change: CronChange,
  args: Record<string, unknown>,
  caller: BuilderMcpCaller,
  deps: BuilderToolDeps
): Promise<BuilderToolResult> {
  const name = requireString(args.name, 100);
  if (!name) return invalid('name is required');
  const meta = deps.findCron(name);
  if (!meta) return invalid(`unknown cron: ${name} (new crons are added in code, by PR)`);
  const reason = requireString(args.reason, 500);
  if (!reason || reason.length < 5) return invalid('reason is required (5-500 characters)');

  if (meta.triggerNowBlastRadius === 'high') {
    if (!typedConfirmMatches(args.confirm, name, { caseInsensitive: true })) {
      return json(
        {
          error: 'confirmation_required',
          detail: `'${name}' has a high blast radius. Re-run with confirm: "${name}".`,
          description: meta.description,
        },
        true
      );
    }
  }

  const now = deps.now();
  const existing = await deps.getCronOverride(name);
  const before: CronState = {
    enabled: existing ? existing.enabled : true,
    schedule: existing?.schedule ?? null,
    timezone: existing?.timezone ?? null,
  };

  let after: CronState;
  if (change === 'reset') {
    after = { enabled: true, schedule: null, timezone: null };
  } else if (change === 'reschedule') {
    const schedule = requireString(args.schedule, 100);
    if (!schedule) return invalid('schedule is required');
    const timezone = requireString(args.timezone, 64) ?? before.timezone ?? meta.timezone;
    const check = checkCronSchedule(schedule, timezone, now);
    if (!check.ok) return json({ error: 'invalid_schedule', detail: check.reason }, true);
    after = {
      enabled: before.enabled,
      schedule: schedule === meta.schedule ? null : schedule,
      timezone: timezone === meta.timezone ? null : timezone,
    };
  } else {
    after = { ...before, enabled: change === 'resume' };
  }

  if (after.enabled && after.schedule === null && after.timezone === null) {
    await deps.clearCronOverride(name);
  } else {
    await deps.saveCronOverride({
      cronName: name,
      ...after,
      reason,
      updatedByUserId: caller.userId,
      now,
    });
  }

  const effective = {
    enabled: after.enabled,
    schedule: after.schedule ?? meta.schedule,
    timezone: after.timezone ?? meta.timezone,
  };
  await deps.audit({
    actionType: `builder_mcp.cron.override.${CHANGE_VERB[change]}`,
    actorUserId: caller.userId,
    payload: { cronName: name, keyId: caller.keyId, before, after: effective, reason },
    auditReason: `Builder (${caller.email}) ${CHANGE_VERB[change]} cron ${name}: ${reason}`,
  });

  return json({
    ok: true,
    cronName: name,
    change: CHANGE_VERB[change],
    effective,
    codeDefault: { schedule: meta.schedule, timezone: meta.timezone },
    appliesWithin: '60 seconds',
  });
}

export function isBuilderTool(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(HANDLERS, name);
}

export async function callBuilderTool(
  name: string,
  args: Record<string, unknown>,
  caller: BuilderMcpCaller,
  deps: BuilderToolDeps
): Promise<BuilderToolResult> {
  const handler = HANDLERS[name];
  if (!handler)
    return { ok: false, code: JSONRPC_METHOD_NOT_FOUND, message: `unknown tool: ${name}` };
  return handler(args, caller, deps);
}
