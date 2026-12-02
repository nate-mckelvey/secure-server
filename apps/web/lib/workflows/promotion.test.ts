/**
 * apps/web/lib/workflows/promotion.test.ts
 *
 * D3 promotion rules + the live-stage access gate, against a fake package
 * registry (so a process owner and a production-ready package exist).
 * LOAD-BEARING pins:
 *   - a promotion is refused above the stage the git manifest is ready for,
 *     and when any frozen case fails
 *   - founders decide anything; admins and the workflow's process owner
 *     decide only that workflow's promotions; members decide nothing
 *   - members see a packaged workflow only once it is LIVE at production;
 *     its process owner from validation; unpackaged workflows unchanged
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import type * as Workflows from '@client/workflows';

vi.mock('@client/workflows', async (importOriginal) => {
  const actual = await importOriginal<typeof Workflows>();
  const base = {
    title: 'Fake',
    version: '2.1.0',
    departments: ['accounting'],
    initiativeOwner: 'owner@client.test',
    dataSources: [{ name: 'Ledger', sensitivityTier: 2 as const, access: 'export' }],
    writesToSystemOfRecord: false,
    readsOutsideContent: false,
    ai: null,
    expectedCostUsdPerRun: { min: 0, max: 0 },
  };
  const kase = (name: string) => ({
    name,
    source: 'production' as const,
    recordedAt: '2026-10-28',
    recordedBy: 'x',
    input: { n: 1 },
    expected: { n: 1 },
  });
  const echo = (input: unknown) => input as Record<string, unknown>;
  const packages = [
    {
      // Ready for production: 5 passing production cases.
      manifest: {
        ...base,
        key: 'invoice-check',
        stage: 'production',
        surface: '/admin/invoice-check',
        processOwner: 'Validator@Client.test',
      },
      cases: ['a', 'b', 'c', 'd', 'e'].map(kase),
      evaluate: echo,
    },
    {
      // Only ready for validation, and one case is broken.
      manifest: {
        ...base,
        key: 'draft-workflow',
        stage: 'validation',
        surface: '/admin/draft-workflow',
        processOwner: null,
      },
      cases: [{ ...kase('broken'), expected: { n: 2 } }],
      evaluate: echo,
    },
  ];
  return {
    ...actual,
    WORKFLOW_PACKAGES: packages,
    findWorkflowPackage: (key: string) => packages.find((p) => p.manifest.key === key) ?? null,
  };
});

import { WORKFLOW_PACKAGES, type WorkflowPackage } from '@client/workflows';

import { canAccessWorkflow, mayApproveWorkflowPromotion } from '@/lib/access-model';

import { checkPromotionRequest, mayDecideAction, WORKFLOW_PROMOTE_ACTION } from './promotion';

describe('checkPromotionRequest', () => {
  it('builds a proposal with the passing test report for a ready package', () => {
    const r = checkPromotionRequest({
      workflowKey: 'invoice-check',
      toStage: 'production',
      reason: 'validated by ops',
    });
    expect(r).toMatchObject({
      ok: true,
      proposal: {
        workflowKey: 'invoice-check',
        toStage: 'production',
        version: '2.1.0',
        testReport: { passed: 5, failed: 0, productionCases: 5 },
      },
    });
  });

  it('refuses a stage above what the git manifest is ready for', () => {
    const r = checkPromotionRequest({
      workflowKey: 'draft-workflow',
      toStage: 'production',
      reason: 'x',
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toMatch(/only ready for "validation"/);
  });

  it('refuses when a frozen case fails', () => {
    const r = checkPromotionRequest({
      workflowKey: 'draft-workflow',
      toStage: 'validation',
      reason: 'x',
    });
    expect((r as { message: string }).message).toMatch(/case "broken" failed/);
  });

  it('refuses unknown packages and non-promotable stages', () => {
    expect(
      checkPromotionRequest({ workflowKey: 'nope', toStage: 'production', reason: 'x' }).ok
    ).toBe(false);
    expect(
      checkPromotionRequest({ workflowKey: 'invoice-check', toStage: 'development', reason: 'x' })
        .ok
    ).toBe(false);
  });
});

describe('who may decide', () => {
  const promote = {
    actionType: WORKFLOW_PROMOTE_ACTION,
    proposalJson: {
      workflowKey: 'invoice-check',
      toStage: 'production',
      version: '2.1.0',
      reason: 'x',
      testReport: { passed: 5, failed: 0, productionCases: 5, cases: [] },
    },
  };
  const revision = { actionType: 'agent.propose_revision', proposalJson: {} };

  it('founders decide anything', () => {
    expect(mayDecideAction({ role: 'founder', email: 'f@x' }, promote)).toBe(true);
    expect(mayDecideAction({ role: 'founder', email: 'f@x' }, revision)).toBe(true);
  });

  it('admins decide promotions but nothing else', () => {
    expect(mayDecideAction({ role: 'admin', email: 'it@x' }, promote)).toBe(true);
    expect(mayDecideAction({ role: 'admin', email: 'it@x' }, revision)).toBe(false);
  });

  it("the process owner decides only their own workflow's promotion (email case-insensitive)", () => {
    const owner = { role: 'client_user', email: 'validator@client.test' };
    expect(mayDecideAction(owner, promote)).toBe(true);
    expect(mayApproveWorkflowPromotion(owner, 'draft-workflow')).toBe(false);
    expect(mayDecideAction(owner, revision)).toBe(false);
  });

  it('builders and other members decide nothing', () => {
    expect(mayDecideAction({ role: 'builder', email: 'b@x' }, promote)).toBe(false);
    expect(mayDecideAction({ role: 'operator', email: 'o@x' }, promote)).toBe(false);
  });
});

describe('live-stage access to packaged workflows', () => {
  const member = (live: Record<string, string>, email = 'staff@client.test') => ({
    role: 'operator',
    departmentKey: 'accounting',
    email,
    liveStages: live,
  });

  it('members of the department do not see a packaged workflow until it is live at production', () => {
    expect(canAccessWorkflow(member({}), '/admin/invoice-check')).toBe(false);
    expect(
      canAccessWorkflow(member({ 'invoice-check': 'validation' }), '/admin/invoice-check')
    ).toBe(false);
    expect(
      canAccessWorkflow(member({ 'invoice-check': 'production' }), '/admin/invoice-check')
    ).toBe(true);
  });

  it('the process owner sees it from validation, even outside the department', () => {
    const owner = {
      role: 'client_user',
      departmentKey: 'operations',
      email: 'validator@client.test',
    };
    expect(canAccessWorkflow({ ...owner, liveStages: {} }, '/admin/invoice-check')).toBe(false);
    expect(
      canAccessWorkflow(
        { ...owner, liveStages: { 'invoice-check': 'validation' } },
        '/admin/invoice-check'
      )
    ).toBe(true);
  });

  it('wide roles see packaged workflows whatever the live stage', () => {
    for (const role of ['founder', 'admin', 'builder']) {
      expect(canAccessWorkflow({ role, departmentKey: null }, '/admin/invoice-check')).toBe(true);
    }
  });

  it('a missing live-stage map fails closed for members', () => {
    expect(
      canAccessWorkflow({ role: 'operator', departmentKey: 'accounting' }, '/admin/invoice-check')
    ).toBe(false);
  });

  it('workflows without a package keep the plain department rule', () => {
    const packages = WORKFLOW_PACKAGES as WorkflowPackage[];
    const index = packages.findIndex((p) => p.manifest.surface === '/admin/invoice-check');
    const removed = packages.splice(index, 1);
    try {
      expect(canAccessWorkflow(member({}), '/admin/invoice-check')).toBe(true);
      expect(
        canAccessWorkflow(
          { role: 'operator', departmentKey: 'operations', liveStages: {} },
          '/admin/invoice-check'
        )
      ).toBe(false);
    } finally {
      packages.splice(index, 0, ...removed);
    }
  });
});
