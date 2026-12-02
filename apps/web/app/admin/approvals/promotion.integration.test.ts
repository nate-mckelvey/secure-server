/**
 * Workflow promotion sign-off — integration test (Phase D3), against a
 * throwaway DB. CI-only (no local MySQL here).
 *
 * Coverage:
 *   1. the proposer cannot approve their own promotion (two-person rule)
 *   2. a member who is not an approver cannot decide it
 *   3. an admin approves → workflow_releases row written (approver ≠
 *      proposer), the action is 'executed', the workflow is live
 *   4. revoking the release takes it out of live use
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as Workflows from '@client/workflows';

import { setupIntegrationTestDb, insertSyntheticUser } from '@/test-utils/server-action-harness';
import type { IntegrationTestDb } from '@/test-utils/server-action-harness';

const authState = vi.hoisted(() => ({ userId: 0 }));

vi.mock('@/auth', () => ({
  auth: async () => (authState.userId > 0 ? { user: { id: String(authState.userId) } } : null),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

// The example package ships at manifest.stage 'development'; promote it as if
// git had already raised it to 'validation'.
vi.mock('@client/workflows', async (importOriginal) => {
  const actual = await importOriginal<typeof Workflows>();
  const packages = actual.WORKFLOW_PACKAGES.map((p) =>
    p.manifest.key === 'invoice-check'
      ? { ...p, manifest: { ...p.manifest, stage: 'validation' as const } }
      : p
  );
  return {
    ...actual,
    WORKFLOW_PACKAGES: packages,
    findWorkflowPackage: (key: string) => packages.find((p) => p.manifest.key === key) ?? null,
  };
});

let harness: IntegrationTestDb;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('workflow-promotion');
});

afterAll(async () => {
  await harness.cleanup();
});

beforeEach(async () => {
  await harness.conn.execute('DELETE FROM workflow_releases');
  await harness.conn.execute('DELETE FROM pending_actions');
  authState.userId = 0;
});

async function userWithRole(role: string): Promise<number> {
  const u = await insertSyntheticUser(harness.conn);
  await harness.conn.execute('UPDATE users SET role = ? WHERE id = ?', [role, u.id]);
  return u.id;
}

async function proposePromotion(proposerUserId: number): Promise<number> {
  const { checkPromotionRequest, WORKFLOW_PROMOTE_ACTION } =
    await import('@/lib/workflows/promotion');
  const check = checkPromotionRequest({
    workflowKey: 'invoice-check',
    toStage: 'validation',
    reason: 'ready for the process owner',
  });
  if (!check.ok) throw new Error(check.message);
  const { createPendingAction } = await import('@client/db');
  const created = await createPendingAction({
    actionType: WORKFLOW_PROMOTE_ACTION,
    proposerUserId,
    proposalJson: { ...check.proposal },
  });
  if (!created.ok) throw new Error(created.error);
  return created.pendingActionId;
}

function decisionForm(pendingActionId: number): FormData {
  const f = new FormData();
  f.set('pendingActionId', String(pendingActionId));
  f.set('reason', 'Checked the cases with the process owner.');
  return f;
}

async function releaseRows(): Promise<Array<Record<string, unknown>>> {
  const [rows] = (await harness.conn.execute(
    'SELECT workflow_key, stage, proposed_by_user_id, approved_by_user_id, revoked_at FROM workflow_releases'
  )) as unknown as [Array<Record<string, unknown>>, unknown];
  return rows;
}

describe('workflow promotion sign-off — integration', () => {
  it('the proposer cannot approve their own promotion', async () => {
    const builder = await userWithRole('builder');
    const id = await proposePromotion(builder);
    authState.userId = await userWithRole('admin');
    // Same person proposing and approving: make the admin the proposer.
    await harness.conn.execute('UPDATE pending_actions SET proposer_user_id = ? WHERE id = ?', [
      authState.userId,
      id,
    ]);

    const { __decidePendingActionForTests } = await import('./actions');
    const res = await __decidePendingActionForTests('approved', decisionForm(id));
    expect(res.ok).toBe(false);
    expect(await releaseRows()).toEqual([]);
  });

  it('a member who is not an approver cannot decide it', async () => {
    const id = await proposePromotion(await userWithRole('builder'));
    const member = await userWithRole('operator');
    authState.userId = member;

    const { __decidePendingActionForTests } = await import('./actions');
    // The gate's notFound() is caught by the action's error boundary and
    // comes back as a refusal; either way nothing is decided or written.
    const res = await __decidePendingActionForTests('approved', decisionForm(id));
    expect(res.ok).toBe(false);
    const [[action]] = (await harness.conn.execute(
      'SELECT status FROM pending_actions WHERE id = ?',
      [id]
    )) as unknown as [[{ status: string }], unknown];
    expect(action.status).toBe('pending');
    expect(await releaseRows()).toEqual([]);
  });

  it('an admin approves: the release is written and the action executed', async () => {
    const builder = await userWithRole('builder');
    const id = await proposePromotion(builder);
    const admin = await userWithRole('admin');
    authState.userId = admin;

    const { __decidePendingActionForTests } = await import('./actions');
    const res = await __decidePendingActionForTests('approved', decisionForm(id));
    expect(res).toMatchObject({ ok: true, kind: 'approved' });

    const rows = await releaseRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workflow_key: 'invoice-check',
      stage: 'validation',
      proposed_by_user_id: builder,
      approved_by_user_id: admin,
      revoked_at: null,
    });
    const [[action]] = (await harness.conn.execute(
      'SELECT status FROM pending_actions WHERE id = ?',
      [id]
    )) as unknown as [[{ status: string }], unknown];
    expect(action.status).toBe('executed');

    const { loadLiveWorkflowStages, revokeLatestWorkflowRelease } = await import('@client/db');
    expect(await loadLiveWorkflowStages()).toEqual({ 'invoice-check': 'validation' });

    await revokeLatestWorkflowRelease({
      workflowKey: 'invoice-check',
      revokedByUserId: builder,
      reason: 'wrong answers reported',
      now: new Date(),
    });
    expect(await loadLiveWorkflowStages()).toEqual({});
  });
});
