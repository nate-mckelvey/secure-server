/**
 * apps/web/lib/builder-mcp/prod-deps.ts
 *
 * Production wiring for the builder MCP: the real key store, user lookup,
 * cron registry + trigger, agent provider, spend ceilings, ledger, and audit
 * log behind the injected interfaces in authenticate.ts / tools.ts.
 */

import 'server-only';

import * as Sentry from '@sentry/nextjs';

import {
  createPendingAction,
  insertAgentInvocation,
  deleteCronOverride,
  loadLiveWorkflowStages,
  revokeLatestWorkflowRelease,
  listWorkflowFeedback,
  summarizeWorkflowFeedback,
  listCronOverrides,
  upsertCronOverride,
} from '@client/db';
import {
  getAgentProvider,
  findScheduledCronJob,
  loadSpendCeilingsConfig,
  resolveAgentCeiling,
} from '@client/shared';
import { triggerCronHandler } from '@client/scheduler-jobs';
import { WORKFLOW_PACKAGES, findWorkflowPackage, runWorkflowTests } from '@client/workflows';

import { ADMIN_SURFACES } from '@/app/admin/_lib/admin-surfaces';
import { WORKFLOW_DEPARTMENTS } from '@/lib/access-model';
import { lookupUserById } from '@/lib/admin/lookup-user';
import { loadSchedulerCronState } from '@/lib/admin/load-scheduler-cron-state';
import { auditLog } from '@/lib/audit-log';
import { WORKFLOW_PROMOTE_ACTION, checkPromotionRequest } from '@/lib/workflows/promotion';
import { feedbackWorkflows } from '@/lib/workflows/feedback';

import type { BuilderMcpAuthDeps } from './authenticate';
import { findBuilderKeyByToken, looksLikeBuilderToken } from './keys';
import type { BuilderToolDeps, CronListing, WorkflowListing } from './tools';

export const PROD_AUTH_DEPS: BuilderMcpAuthDeps = {
  looksLikeToken: looksLikeBuilderToken,
  findKey: findBuilderKeyByToken,
  findUser: async (userId) => {
    const user = await lookupUserById(userId);
    return user
      ? { id: user.id, email: user.email, role: user.role, deletedAt: user.deletedAt }
      : null;
  },
  now: () => new Date(),
};

async function listWorkflows(): Promise<WorkflowListing[]> {
  const liveStages = await loadLiveWorkflowStages();
  return Object.entries(WORKFLOW_DEPARTMENTS).map(([href, departments]) => {
    const surface = ADMIN_SURFACES.find((s) => s.href === href);
    const pkg = WORKFLOW_PACKAGES.find((p) => p.manifest.surface === href) ?? null;
    return {
      href,
      label: surface?.label ?? href,
      description: surface?.description ?? '',
      departments,
      package: pkg
        ? {
            key: pkg.manifest.key,
            manifest: pkg.manifest,
            liveStage: liveStages[pkg.manifest.key] ?? null,
            cases: {
              total: pkg.cases.length,
              production: pkg.cases.filter((c) => c.source === 'production').length,
              synthetic: pkg.cases.filter((c) => c.source === 'synthetic').length,
            },
          }
        : null,
    };
  });
}

async function listCrons(): Promise<CronListing[]> {
  const state = await loadSchedulerCronState();
  return state.rows.map((row) => ({
    name: row.meta.name,
    schedule: row.meta.schedule,
    timezone: row.meta.timezone,
    blastRadius: row.meta.triggerNowBlastRadius,
    description: row.meta.description,
    health: row.health,
    enabled: row.enabled,
    codeSchedule: row.codeSchedule,
    override: row.override
      ? {
          reason: row.override.reason,
          updatedAt: row.override.updatedAt.toISOString(),
          updatedByUserId: row.override.updatedByUserId,
        }
      : null,
    nextTickUtc: row.nextTickUtc ? row.nextTickUtc.toISOString() : null,
    lastRun:
      row.audit.kind === 'has_history'
        ? {
            at: row.audit.lastRow.createdAt.toISOString(),
            actionType: row.audit.lastRow.actionType,
            outcome: row.audit.lastRow.outcome,
          }
        : null,
  }));
}

export const PROD_TOOL_DEPS: BuilderToolDeps = {
  listWorkflows,
  listCrons,
  findCron: findScheduledCronJob,
  async triggerCron(name) {
    const r = await triggerCronHandler(name);
    if (r.kind === 'lock_held') return { kind: 'lock_held', secondsRemaining: r.secondsRemaining };
    if (r.kind === 'handler_threw') {
      return { kind: 'handler_threw', durationMs: r.durationMs, message: r.error.message };
    }
    return { kind: 'ok', durationMs: r.durationMs, lockAcquired: r.lockAcquired };
  },
  async requestPromotion({ key, toStage, reason, proposerUserId }) {
    const check = checkPromotionRequest({ workflowKey: key, toStage, reason });
    if (!check.ok) return check;
    const created = await createPendingAction({
      actionType: WORKFLOW_PROMOTE_ACTION,
      proposerUserId,
      proposalJson: { ...check.proposal },
    });
    if (!created.ok)
      return { ok: false, message: `could not record the request: ${created.error}` };
    const t = check.proposal.testReport;
    return {
      ok: true,
      pendingActionId: created.pendingActionId,
      testSummary: `${t.passed} passed, ${t.failed} failed, ${t.productionCases} production cases`,
    };
  },
  async demoteWorkflow({ key, reason, userId, now }) {
    const revoked = await revokeLatestWorkflowRelease({
      workflowKey: key,
      revokedByUserId: userId,
      reason,
      now,
    });
    if (!revoked) return { ok: false, message: `"${key}" has no live release to revoke` };
    return { ok: true, revokedStage: revoked.stage, revokedVersion: revoked.version };
  },
  feedbackWorkflowKeys: () => feedbackWorkflows().map((w) => w.key),
  async listFeedback({ workflowKeys, status, limit }) {
    const [summary, items] = await Promise.all([
      summarizeWorkflowFeedback(workflowKeys),
      listWorkflowFeedback({ workflowKeys, status, limit }),
    ]);
    return {
      summary,
      items: items.map((f) => ({
        id: f.id,
        workflow: f.workflowKey,
        version: f.workflowVersion,
        run: f.runRef,
        rating: f.rating,
        suggestion: f.isSuggestion,
        comment: f.comment,
        from: { role: f.userRole, department: f.userDepartment },
        at: f.createdAt.toISOString(),
        status: f.status,
        triage: f.triageOutcome ? { outcome: f.triageOutcome, note: f.triageNote } : null,
      })),
    };
  },
  runWorkflowTests(key) {
    const pkg = findWorkflowPackage(key);
    return pkg ? runWorkflowTests(pkg) : null;
  },
  async getCronOverride(name) {
    return (await listCronOverrides()).find((o) => o.cronName === name) ?? null;
  },
  saveCronOverride: (row) => upsertCronOverride(row),
  clearCronOverride: (name) => deleteCronOverride(name),
  // The portal-wide AI switch picks the provider (AI_PROVIDER; default none).
  get agents() {
    return getAgentProvider();
  },
  ceilingFor: (agentSlug) => resolveAgentCeiling(agentSlug, loadSpendCeilingsConfig()),
  async ledgerAgentRun(row) {
    try {
      return await insertAgentInvocation(row);
    } catch (err) {
      Sentry.captureException(err, { tags: { area: 'builder_mcp.agent_invocation_ledger' } });
      return null;
    }
  },
  audit: (entry) =>
    auditLog({
      actionType: entry.actionType,
      actorUserId: entry.actorUserId,
      targetType: 'builder_mcp',
      payload: entry.payload,
      auditReason: entry.auditReason,
    }),
  now: () => new Date(),
};
