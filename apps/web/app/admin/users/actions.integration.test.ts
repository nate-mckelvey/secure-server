/**
 * apps/web/app/admin/users/actions.integration.test.ts
 *
 * S111 Wave 4 test #2 — `gdprEraseUserWithCascadeAction` (S91 / P15-65f
 * THIRD orchestrator class clone). Validates the synchronous Server
 * Action layer against a real ephemeral MySQL DB:
 *
 *   1. Pre-condition guard: `users.deletedAt IS NOT NULL` is required
 *      before the action can fire. The S89 soft-delete must have
 *      already run.
 *   2. Synchronous audit row `admin.user.gdpr_erase_with_cascade.started`
 *      carries the idempotencyKey + confirmedSubjectEmail +
 *      requestSource + requestReference (auditor-required forensic
 *      trail per S89 codification).
 *   3. Worker-dormant fallback writes the audit row but DOES NOT enqueue
 *      and DOES NOT write the `orchestrator.gdpr_erasure.enqueued` row.
 *
 * The unit-test counterpart at `actions.test.ts` mocks @client/db entirely;
 * this file mocks only framework boundaries (next/headers, next/cache,
 * sentry, auth-helpers) and lets the real @client/db / @client/shared /
 * @/lib/audit-log stack write to the throwaway DB.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

import {
  setupIntegrationTestDb,
  insertSyntheticFounder,
  insertSyntheticUser,
} from '@/test-utils/server-action-harness';
import type { IntegrationTestDb } from '@/test-utils/server-action-harness';

const mocks = vi.hoisted(() => ({
  requireFounder: vi.fn(),
  enqueueGdprEraseUser: vi.fn(),
  sentryCaptureException: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: () => ({ get: () => '203.0.113.7' }),
  cookies: () => ({ get: () => undefined }),
}));

vi.mock('next/cache', () => ({
  revalidatePath: (...args: unknown[]) => mocks.revalidatePath(...args),
  revalidateTag: vi.fn(),
}));

vi.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
}));

vi.mock('@/lib/auth-helpers', () => ({
  requireFounder: (...args: unknown[]) => mocks.requireFounder(...args),
}));

vi.mock('@client/shared', async () => {
  const real = await vi.importActual<Record<string, unknown>>('@client/shared');
  return {
    ...real,
    enqueueGdprEraseUser: (...args: unknown[]) => mocks.enqueueGdprEraseUser(...args),
  };
});

let harness: IntegrationTestDb;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('admin-users-gdpr-erase');
});

afterAll(async () => {
  await harness.cleanup();
});

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.REDIS_URL;
});

async function loadAuditRowsForTarget(
  targetType: string,
  targetId: number
): Promise<Array<{ action_type: string; payload: Record<string, unknown> }>> {
  const [rows] = (await harness.conn.execute(
    `SELECT action_type, payload_json FROM audit_log
       WHERE target_type = ? AND target_id = ?
       ORDER BY id ASC`,
    [targetType, targetId]
  )) as [Array<{ action_type: string; payload_json: Record<string, unknown> }>, unknown];
  return rows.map((r) => ({ action_type: r.action_type, payload: r.payload_json }));
}

describe('gdprEraseUserWithCascadeAction — integration', () => {
  it('happy path (soft-deleted target, REDIS_URL unset) — writes started audit row, no enqueue, no cascade-enqueued row', async () => {
    const founder = await insertSyntheticFounder(harness.conn, {
      email: 'founder-gdpr@s111.local',
    });
    const target = await insertSyntheticUser(harness.conn, {
      email: 'subject@s111.local',
      role: 'client_user',
      softDeleted: true, // S91 pre-condition: deletedAt MUST be set
    });

    mocks.requireFounder.mockResolvedValue({
      id: founder.id,
      email: founder.email,
      name: founder.name,
      role: 'founder',
    });

    const { gdprEraseUserWithCascadeAction } = await import('./actions');

    const fd = new FormData();
    fd.set('userId', String(target.id));
    fd.set('requestSource', 'gdpr_erasure');
    fd.set(
      'requestReference',
      'EU-DPA ticket #2026-05-19-001 verified subject identity via signed request'
    );

    const result = await gdprEraseUserWithCascadeAction(null, fd);

    expect(result.ok).toBe(true);
    if (result.ok && result.kind === 'gdpr_erase_with_cascade') {
      expect(result.userId).toBe(target.id);
      expect(result.confirmedSubjectEmail).toBe(target.email);
      expect(result.requestSource).toBe('gdpr_erasure');
      expect(result.cascadeEnqueued).toBe(false);
      expect(result.cascadeJobId).toBeNull();
      expect(result.idempotencyKey).toMatch(new RegExp(`^gdpr-erasure:${target.id}:\\d+$`));
    } else {
      throw new Error(`expected gdpr_erase_with_cascade result, got ${JSON.stringify(result)}`);
    }

    // Audit row: exactly ONE — the synchronous-start row. No
    // orchestrator.gdpr_erasure.enqueued row because REDIS_URL is unset.
    const auditRows = await loadAuditRowsForTarget('user', target.id);
    expect(auditRows.length).toBe(1);
    expect(auditRows[0]!.action_type).toBe('admin.user.gdpr_erase_with_cascade.started');
    expect(auditRows[0]!.payload).toMatchObject({
      userId: target.id,
      confirmedSubjectEmail: target.email,
      requestSource: 'gdpr_erasure',
      // requestReference text varies per test — assert presence + type only
    });
    expect(typeof auditRows[0]!.payload.idempotencyKey).toBe('string');
    expect(typeof auditRows[0]!.payload.triggerTimestampMs).toBe('number');
    expect(typeof auditRows[0]!.payload.requestReference).toBe('string');

    expect(mocks.enqueueGdprEraseUser).not.toHaveBeenCalled();
  });

  it('pre-condition failure — target.deletedAt IS NULL → UserNotSoftDeletedError + NO DB writes', async () => {
    const founder = await insertSyntheticFounder(harness.conn, {
      email: 'founder-gdpr-precond@s111.local',
    });
    const target = await insertSyntheticUser(harness.conn, {
      email: 'subject-active@s111.local',
      role: 'client_user',
      softDeleted: false, // pre-condition violated
    });

    mocks.requireFounder.mockResolvedValue({
      id: founder.id,
      email: founder.email,
      name: founder.name,
      role: 'founder',
    });

    const { gdprEraseUserWithCascadeAction } = await import('./actions');

    const fd = new FormData();
    fd.set('userId', String(target.id));
    fd.set('requestSource', 'gdpr_erasure');
    fd.set('requestReference', 'verified subject identity 2026-05-19');

    const result = await gdprEraseUserWithCascadeAction(null, fd);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.name).toBe('UserNotSoftDeletedError');
    }

    // No audit_log row for this user — guardrail fires BEFORE auditLog.
    const auditRows = await loadAuditRowsForTarget('user', target.id);
    expect(auditRows.length).toBe(0);

    expect(mocks.enqueueGdprEraseUser).not.toHaveBeenCalled();
  });
});
