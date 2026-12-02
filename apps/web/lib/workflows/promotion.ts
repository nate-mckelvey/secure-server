/**
 * apps/web/lib/workflows/promotion.ts
 *
 * Phase D3 — promoting a workflow package to go LIVE at a stage, with
 * two-person sign-off.
 *
 *   1. A builder calls workflow_promote over the builder MCP. The request is
 *      refused unless the deployed package is READY for that stage
 *      (manifest.stage, release-gated in CI) and every frozen case passes
 *      on the server right now. It is recorded as a held pending_actions
 *      row ('workflow.promote') carrying that test report.
 *   2. A different person — a founder, an admin (IT), or the workflow's
 *      process owner (the validator) — approves it at /admin/approvals.
 *   3. Approval writes the workflow_releases row and marks the action
 *      executed. From then on the workflow is live at that stage
 *      (lib/access-model.ts canAccessWorkflow).
 */

import 'server-only';

import {
  WORKFLOW_STAGES,
  findWorkflowPackage,
  releaseViolations,
  runWorkflowTests,
  type WorkflowStage,
  type WorkflowTestReport,
} from '@client/workflows';

import { mayApproveWorkflowPromotion, type AccessSubject } from '@/lib/access-model';

export const WORKFLOW_PROMOTE_ACTION = 'workflow.promote';

export const PROMOTABLE_STAGES: readonly WorkflowStage[] = ['validation', 'production'];

export interface PromotionProposal {
  workflowKey: string;
  toStage: WorkflowStage;
  version: string;
  reason: string;
  testReport: Pick<WorkflowTestReport, 'passed' | 'failed' | 'productionCases'> & {
    cases: string[];
  };
}

export type PromotionCheck =
  | { ok: true; proposal: PromotionProposal }
  | { ok: false; message: string };

function stageRank(stage: string): number {
  return (WORKFLOW_STAGES as readonly string[]).indexOf(stage);
}

/**
 * Build the proposal for a promotion request, or explain why it may not be
 * requested. Pure apart from running the package's frozen cases.
 */
export function checkPromotionRequest(opts: {
  workflowKey: string;
  toStage: string;
  reason: string;
}): PromotionCheck {
  const pkg = findWorkflowPackage(opts.workflowKey);
  if (!pkg) return { ok: false, message: `no workflow package "${opts.workflowKey}"` };
  if (!(PROMOTABLE_STAGES as readonly string[]).includes(opts.toStage)) {
    return { ok: false, message: `to_stage must be one of: ${PROMOTABLE_STAGES.join(', ')}` };
  }
  const toStage = opts.toStage as WorkflowStage;
  if (stageRank(toStage) > stageRank(pkg.manifest.stage)) {
    return {
      ok: false,
      message: `"${pkg.manifest.key}" is only ready for "${pkg.manifest.stage}" (manifest.stage in git). Raise the manifest stage by PR first — the CI release gate checks it.`,
    };
  }
  const violations = releaseViolations({ ...pkg, manifest: { ...pkg.manifest, stage: toStage } });
  if (violations.length > 0) {
    return { ok: false, message: `release rules not met: ${violations.join('; ')}` };
  }
  const report = runWorkflowTests(pkg);
  return {
    ok: true,
    proposal: {
      workflowKey: pkg.manifest.key,
      toStage,
      version: pkg.manifest.version,
      reason: opts.reason,
      testReport: {
        passed: report.passed,
        failed: report.failed,
        productionCases: report.productionCases,
        cases: report.results.map((r) => `${r.passed ? 'PASS' : 'FAIL'} ${r.source}: ${r.name}`),
      },
    },
  };
}

export function parsePromotionProposal(raw: unknown): PromotionProposal | null {
  const p = raw as Partial<PromotionProposal> | null;
  if (!p || typeof p.workflowKey !== 'string' || typeof p.toStage !== 'string') return null;
  if (!(PROMOTABLE_STAGES as readonly string[]).includes(p.toStage)) return null;
  if (typeof p.version !== 'string' || typeof p.reason !== 'string' || !p.testReport) return null;
  return p as PromotionProposal;
}

/**
 * May `actor` decide this queued action? Founders decide anything; anyone
 * else only workflow promotions they are an approver for.
 */
export function mayDecideAction(
  actor: Pick<AccessSubject, 'role' | 'email'>,
  action: { actionType: string; proposalJson: unknown }
): boolean {
  if (actor.role === 'founder') return true;
  if (action.actionType !== WORKFLOW_PROMOTE_ACTION) return false;
  const proposal = parsePromotionProposal(action.proposalJson);
  return !!proposal && mayApproveWorkflowPromotion(actor, proposal.workflowKey);
}
