/**
 * Workflow feedback — integration test (Phase D4), against a throwaway DB.
 * CI-only (no local MySQL here).
 *
 * Coverage:
 *   1. a department member submits feedback on their workflow; the context
 *      (role, department, run, version) is captured server-side
 *   2. a member of another department cannot submit on it
 *   3. a builder cannot triage; a founder can, and the row becomes triaged
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

let harness: IntegrationTestDb;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('workflow-feedback');
});

afterAll(async () => {
  await harness.cleanup();
});

beforeEach(async () => {
  await harness.conn.execute('DELETE FROM workflow_feedback');
  await harness.conn.execute('DELETE FROM workflow_releases');
  // Members see a packaged workflow only once it is live at production.
  await harness.conn.execute(
    `INSERT INTO workflow_releases
       (workflow_key, stage, version, test_report_json, reason,
        proposed_by_user_id, approved_by_user_id, pending_action_id, approved_at)
     VALUES ('invoice-check', 'production', '1.0.0', '{}', 'signed off', 1, 2, 1, NOW(3))`
  );
  authState.userId = 0;
});

async function typeId(typeKey: string): Promise<number> {
  await harness.conn.execute(
    `INSERT IGNORE INTO user_types (type_key, label, active, created_at, updated_at)
     VALUES (?, ?, TRUE, NOW(3), NOW(3))`,
    [typeKey, typeKey]
  );
  const [rows] = (await harness.conn.execute('SELECT id FROM user_types WHERE type_key = ?', [
    typeKey,
  ])) as unknown as [Array<{ id: number }>, unknown];
  return rows[0]!.id;
}

async function user(role: string, department: string | null = null): Promise<number> {
  const u = await insertSyntheticUser(harness.conn);
  const deptId = department ? await typeId(department) : null;
  await harness.conn.execute('UPDATE users SET role = ?, user_type_id = ? WHERE id = ?', [
    role,
    deptId,
    u.id,
  ]);
  return u.id;
}

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

async function feedbackRows(): Promise<Array<Record<string, unknown>>> {
  const [rows] = (await harness.conn.execute(
    'SELECT id, workflow_key, user_role, user_department, run_ref, rating, status, triage_outcome FROM workflow_feedback'
  )) as unknown as [Array<Record<string, unknown>>, unknown];
  return rows;
}

describe('workflow feedback — integration', () => {
  it('a department member submits; context is captured server-side', async () => {
    authState.userId = await user('client_user', 'accounting');
    const { submitWorkflowFeedbackAction } = await import('./actions');
    const res = await submitWorkflowFeedbackAction(
      null,
      form({
        surface: '/admin/invoice-check',
        rating: 'down',
        comment: 'Invoice 4410 shows a match but was overbilled.',
        runRef: 'report:2026-10-28',
        pagePath: '/admin/invoice-check',
      })
    );
    expect(res).toEqual({ ok: true });
    expect(await feedbackRows()).toEqual([
      expect.objectContaining({
        workflow_key: 'invoice-check',
        user_role: 'client_user',
        user_department: 'accounting',
        run_ref: 'report:2026-10-28',
        rating: 'down',
        status: 'new',
      }),
    ]);
  });

  it('a member of another department cannot submit on it', async () => {
    authState.userId = await user('operator', 'operations');
    const { submitWorkflowFeedbackAction } = await import('./actions');
    await expect(
      submitWorkflowFeedbackAction(null, form({ surface: '/admin/invoice-check', rating: 'up' }))
    ).rejects.toThrow();
    expect(await feedbackRows()).toEqual([]);
  });

  it('a builder cannot triage; a founder can', async () => {
    authState.userId = await user('client_user', 'accounting');
    const { submitWorkflowFeedbackAction, triageWorkflowFeedbackAction } =
      await import('./actions');
    await submitWorkflowFeedbackAction(
      null,
      form({ surface: '/admin/invoice-check', comment: 'Add the vendor name.', isSuggestion: 'on' })
    );
    const id = String((await feedbackRows())[0]!.id);

    authState.userId = await user('builder');
    await triageWorkflowFeedbackAction(form({ feedbackId: id, outcome: 'sop' }));
    expect((await feedbackRows())[0]).toMatchObject({ status: 'new', triage_outcome: null });

    authState.userId = await user('founder');
    await triageWorkflowFeedbackAction(
      form({ feedbackId: id, outcome: 'sop', note: 'Add to step 3.' })
    );
    expect((await feedbackRows())[0]).toMatchObject({ status: 'triaged', triage_outcome: 'sop' });
  });
});
