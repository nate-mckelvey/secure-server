/**
 * apps/worker/src/orchestrators/gdpr-erasure.integration.test.ts
 *
 * S111 Wave 5 test #3 — `processGdprEraseUserJob` (S91 / P15-65f THIRD
 * orchestrator class clone; regulated-data cascade for GDPR Article 17
 * / CCPA §1798.105 erasure) direct-invoke integration test against a
 * real ephemeral MySQL DB.
 *
 * Load-bearing surface: the cascade touches THREE tables besides
 * audit_log (chat_messages + agent_invocations + audit_log.redactedAt).
 * Each effect uses an `IS NULL` filter for idempotent retries. The
 * test verifies:
 *
 *   (1) chat_messages owned by the subject user (via chat_sessions.
 *       ownerUserId JOIN) with role='user' AND deleted_at IS NULL
 *       get their deleted_at set. Non-user-authored turns (role=
 *       'assistant') are UNTOUCHED. Another tenant's user-authored
 *       turn is UNTOUCHED.
 *
 *   (2) agent_invocations.user_id = subject AND deleted_at IS NULL
 *       get deleted_at set; sibling user's rows UNTOUCHED.
 *
 *   (3) audit_log rows target_type='user' AND target_id=subject AND
 *       redacted_at IS NULL get redacted_at set (acceleration; the
 *       daily-redaction cron does the payload_json surgery on its
 *       next pass).
 *
 *   (4) send_gdpr_completion_email helper called once with the
 *       PRE-redaction confirmedSubjectEmail.
 *
 *   (5) Per-effect + completion audit rows landed.
 *
 * Coverage (one focused happy-path test — unit-test counterpart at
 * gdpr-erasure.test.ts covers per-effect retry / partial-failure
 * branches).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

import {
  setupIntegrationTestDb,
  insertSyntheticTotpEnrollment,
  insertSyntheticRecoveryCodes,
  insertSyntheticWebauthnCredential,
  insertSyntheticTrustedDevice,
  insertSyntheticPushSubscription,
  insertSyntheticEmailOtpSecret,
} from '../../test-utils/worker-job-harness';
import type { IntegrationTestDb } from '../../test-utils/worker-job-harness';

const mocks = vi.hoisted(() => ({
  sendGdprCompletionEmail: vi.fn(),
  sentryCaptureException: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
}));

vi.mock('@sentry/node', () => ({
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
}));

vi.mock('./_lib/send-gdpr-completion-email', () => ({
  sendGdprCompletionEmail: (...args: unknown[]) => mocks.sendGdprCompletionEmail(...args),
}));

let harness: IntegrationTestDb;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('gdpr-erasure-processor');
});

afterAll(async () => {
  await harness.cleanup();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sendGdprCompletionEmail.mockResolvedValue({
    providerMessageId: 'resend-msg-id-gdpr-s111',
  });
});

interface InsertResult {
  insertId: number;
}

async function insertUser(opts: { email?: string } = {}): Promise<number> {
  const email =
    opts.email ??
    `gdpr-user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@s111-gdpr.local`;
  const [r] = (await harness.conn.execute(
    `INSERT INTO users (email, name, role, email_verified, created_at, updated_at)
     VALUES (?, 'GDPR User', 'client_user', NOW(3), NOW(3), NOW(3))`,
    [email]
  )) as unknown as [InsertResult, unknown];
  return r.insertId;
}

async function insertChatSession(opts: { ownerUserId: number }): Promise<number> {
  const [r] = (await harness.conn.execute(
    `INSERT INTO chat_sessions
       (name, owner_user_id, status, last_message_at, created_at, updated_at)
     VALUES (?, ?, 'active', NOW(3), NOW(3), NOW(3))`,
    [`Chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, opts.ownerUserId]
  )) as unknown as [InsertResult, unknown];
  return r.insertId;
}

async function insertChatMessage(opts: {
  chatSessionId: number;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
}): Promise<number> {
  const [r] = (await harness.conn.execute(
    `INSERT INTO chat_messages (chat_session_id, role, content_markdown, created_at)
     VALUES (?, ?, ?, NOW(3))`,
    [opts.chatSessionId, opts.role, opts.content]
  )) as unknown as [InsertResult, unknown];
  return r.insertId;
}

async function insertAgentInvocation(opts: {
  userId: number;
  chatSessionId: number | null;
}): Promise<number> {
  const [r] = (await harness.conn.execute(
    `INSERT INTO agent_invocations
       (agent_id, agent_name, model, input_tokens, output_tokens, cost_usd,
        chat_session_id, user_id, started_at, completed_at, created_at)
     VALUES (?, ?, 'claude-haiku-4-5-20251001', 100, 50, 0.0010,
             ?, ?, NOW(3), NOW(3), NOW(3))`,
    [
      `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      'Test Agent',
      opts.chatSessionId,
      opts.userId,
    ]
  )) as unknown as [InsertResult, unknown];
  return r.insertId;
}

async function insertAuditLogRow(opts: {
  actorUserId: number;
  targetUserId: number;
}): Promise<number> {
  const [r] = (await harness.conn.execute(
    `INSERT INTO audit_log (action_type, actor_user_id, target_type, target_id,
                            payload_json, audit_reason, created_at)
     VALUES ('test.prior.action', ?, 'user', ?, ?, 'prior PII-bearing row', NOW(3))`,
    [opts.actorUserId, opts.targetUserId, JSON.stringify({ note: 'pre-erasure trail' })]
  )) as unknown as [InsertResult, unknown];
  return r.insertId;
}

describe('processGdprEraseUserJob — integration', () => {
  it('happy path runs 4 effects: soft-delete user chat_messages + agent_invocations + accelerate audit_log redaction + send completion email', async () => {
    const subjectUserId = await insertUser({ email: 'subject-gdpr@s111.local' });
    const siblingUserId = await insertUser({ email: 'sibling-gdpr@s111.local' });

    // Subject's chat_session with one user-authored + one assistant-authored
    // turn. Cascade should touch the user turn ONLY.
    const subjectChatSessionId = await insertChatSession({ ownerUserId: subjectUserId });
    const subjectUserMsgId = await insertChatMessage({
      chatSessionId: subjectChatSessionId,
      role: 'user',
      content: 'subject-user-turn',
    });
    const subjectAssistantMsgId = await insertChatMessage({
      chatSessionId: subjectChatSessionId,
      role: 'assistant',
      content: 'subject-assistant-turn',
    });

    // Sibling's chat_session + user turn — UNTOUCHED by the cascade.
    const siblingChatSessionId = await insertChatSession({ ownerUserId: siblingUserId });
    const siblingUserMsgId = await insertChatMessage({
      chatSessionId: siblingChatSessionId,
      role: 'user',
      content: 'sibling-user-turn',
    });

    // Subject's agent_invocation — cascade should soft-delete.
    const subjectInvocationId = await insertAgentInvocation({
      userId: subjectUserId,
      chatSessionId: subjectChatSessionId,
    });

    // Sibling's agent_invocation — UNTOUCHED.
    const siblingInvocationId = await insertAgentInvocation({
      userId: siblingUserId,
      chatSessionId: siblingChatSessionId,
    });

    // Prior audit_log row targeting the subject (e.g. a prior soft-delete).
    // Cascade should set redacted_at on this row.
    const actorUserId = await insertUser({ email: 'actor-gdpr@s111.local' });
    const priorAuditRowId = await insertAuditLogRow({
      actorUserId,
      targetUserId: subjectUserId,
    });

    const triggerTimestampMs = Date.now();
    const idempotencyKey = `gdpr-erasure:${subjectUserId}:${triggerTimestampMs}`;

    const { processGdprEraseUserJob } = await import('./gdpr-erasure');

    const result = await processGdprEraseUserJob({
      userId: subjectUserId,
      triggerTimestampMs,
      actorUserId,
      confirmedSubjectEmail: 'subject-gdpr@s111.local',
      requestSource: 'gdpr_erasure',
      requestReference: 'EU-DPA ticket #2026-05-19-001',
      jobId: idempotencyKey,
      attemptNumber: 1,
    });

    expect(result.idempotencyKey).toBe(idempotencyKey);
    expect(result.perStepOutcomes.length).toBeGreaterThanOrEqual(4);
    expect(result.perStepOutcomes.map((s) => s.effectName)).toEqual(
      expect.arrayContaining([
        'cascade_soft_delete_chat_messages',
        'cascade_soft_delete_agent_invocations',
        'accelerate_audit_log_redaction',
        'send_gdpr_completion_email',
      ])
    );

    // Effect (0): subject user-authored chat_message soft-deleted.
    const [subjectUserMsgRows] = (await harness.conn.execute(
      `SELECT deleted_at FROM chat_messages WHERE id = ?`,
      [subjectUserMsgId]
    )) as [Array<{ deleted_at: Date | null }>, unknown];
    expect(subjectUserMsgRows[0]!.deleted_at).toBeInstanceOf(Date);

    // Effect (0) — UNTOUCHED: subject assistant-authored chat_message.
    const [subjectAssistantMsgRows] = (await harness.conn.execute(
      `SELECT deleted_at FROM chat_messages WHERE id = ?`,
      [subjectAssistantMsgId]
    )) as [Array<{ deleted_at: Date | null }>, unknown];
    expect(subjectAssistantMsgRows[0]!.deleted_at).toBeNull();

    // Effect (0) — UNTOUCHED: sibling user-authored message (different owner).
    const [siblingUserMsgRows] = (await harness.conn.execute(
      `SELECT deleted_at FROM chat_messages WHERE id = ?`,
      [siblingUserMsgId]
    )) as [Array<{ deleted_at: Date | null }>, unknown];
    expect(siblingUserMsgRows[0]!.deleted_at).toBeNull();

    // Effect (1): subject's agent_invocation soft-deleted.
    const [subjectInvocationRows] = (await harness.conn.execute(
      `SELECT deleted_at FROM agent_invocations WHERE id = ?`,
      [subjectInvocationId]
    )) as [Array<{ deleted_at: Date | null }>, unknown];
    expect(subjectInvocationRows[0]!.deleted_at).toBeInstanceOf(Date);

    // Effect (1) — UNTOUCHED: sibling's agent_invocation.
    const [siblingInvocationRows] = (await harness.conn.execute(
      `SELECT deleted_at FROM agent_invocations WHERE id = ?`,
      [siblingInvocationId]
    )) as [Array<{ deleted_at: Date | null }>, unknown];
    expect(siblingInvocationRows[0]!.deleted_at).toBeNull();

    // Effect (2): prior audit_log row targeting the subject got
    // redacted_at set (acceleration; the daily-redaction cron's NEXT pass
    // will do the payload_json surgery — see processor header).
    const [priorAuditRows] = (await harness.conn.execute(
      `SELECT redacted_at FROM audit_log WHERE id = ?`,
      [priorAuditRowId]
    )) as [Array<{ redacted_at: Date | null }>, unknown];
    expect(priorAuditRows[0]!.redacted_at).toBeInstanceOf(Date);

    // Effect (3): GDPR-completion email helper invoked once with the
    // PRE-redaction subject email (captured at enqueue time per S91
    // element 3 — email-recipient-load-BEFORE-redaction).
    expect(mocks.sendGdprCompletionEmail).toHaveBeenCalledTimes(1);
    const emailArgs = mocks.sendGdprCompletionEmail.mock.calls[0]![0] as {
      userId: number;
      confirmedSubjectEmail: string;
      idempotencyKey: string;
    };
    expect(emailArgs).toMatchObject({
      userId: subjectUserId,
      confirmedSubjectEmail: 'subject-gdpr@s111.local',
      idempotencyKey,
    });

    // Per-effect + completion audit rows landed.
    const [auditRows] = (await harness.conn.execute(
      `SELECT action_type FROM audit_log
         WHERE target_type = 'user' AND target_id = ?
         ORDER BY id ASC`,
      [subjectUserId]
    )) as [Array<{ action_type: string }>, unknown];
    const actionTypes = auditRows.map((r) => r.action_type);
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.cascade_soft_delete_chat_messages.ok');
    expect(actionTypes).toContain(
      'orchestrator.gdpr_erasure.cascade_soft_delete_agent_invocations.ok'
    );
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.accelerate_audit_log_redaction.ok');
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.send_gdpr_completion_email.ok');
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.completed');
  });

  // -------------------------------------------------------------------------
  // S114 Wave 5 — 10-effect lifecycle (extends carry-NEW-S111-coverage-
  // expansion-remainder for the GDPR cascade). Seeds rows in ALL 6 newer
  // tables added since S99-S113 and asserts each effect fires + audit trail
  // shows 10 per-effect .ok rows + 1 .completed row with totalSteps=10.
  // -------------------------------------------------------------------------
  it('S113 10-effect lifecycle: hard-deletes ALL 2FA-class member rows + soft-deletes TOTP secret + completion email', async () => {
    const subjectUserId = await insertUser({ email: 'subject-10effect@s114.local' });
    const actorUserId = await insertUser({ email: 'actor-10effect@s114.local' });

    // Soft-deletable user-authored chat content (effects 0 + 1 + 2).
    const subjectChatSessionId = await insertChatSession({ ownerUserId: subjectUserId });
    await insertChatMessage({
      chatSessionId: subjectChatSessionId,
      role: 'user',
      content: 's114-w5-user-turn',
    });
    await insertAgentInvocation({
      userId: subjectUserId,
      chatSessionId: subjectChatSessionId,
    });
    await insertAuditLogRow({ actorUserId, targetUserId: subjectUserId });

    // Step 3 — active TOTP secret.
    const { secretId: totpSecretId } = await insertSyntheticTotpEnrollment(harness.conn, {
      userId: subjectUserId,
    });

    // Step 4 — 10 recovery codes (2 used + 8 unused).
    await insertSyntheticRecoveryCodes(harness.conn, {
      userId: subjectUserId,
      count: 10,
      usedCount: 2,
    });

    // Step 5 — 2 webauthn credentials.
    for (let i = 0; i < 2; i++) {
      await insertSyntheticWebauthnCredential(harness.conn, {
        userId: subjectUserId,
        deviceName: `Device ${i}`,
      });
    }

    // Step 6 — 3 trusted devices.
    for (let i = 0; i < 3; i++) {
      await insertSyntheticTrustedDevice(harness.conn, {
        userId: subjectUserId,
        deviceName: `TrustedDevice${i}`,
      });
    }

    // Step 7 — 1 push subscription.
    await insertSyntheticPushSubscription(harness.conn, {
      userId: subjectUserId,
      deviceName: 'iPhone',
    });

    // Step 8 — 3 email-OTP secret rows (1 consumed + 2 pending).
    for (let i = 0; i < 3; i++) {
      await insertSyntheticEmailOtpSecret(harness.conn, {
        userId: subjectUserId,
        userEmail: 'subject-10effect@s114.local',
        consumedAt: i === 0 ? new Date() : null,
      });
    }

    const triggerTimestampMs = Date.now();
    const idempotencyKey = `gdpr-erasure:${subjectUserId}:${triggerTimestampMs}`;

    const { processGdprEraseUserJob } = await import('./gdpr-erasure');

    const result = await processGdprEraseUserJob({
      userId: subjectUserId,
      triggerTimestampMs,
      actorUserId,
      confirmedSubjectEmail: 'subject-10effect@s114.local',
      requestSource: 'gdpr_erasure',
      requestReference: 'S114 W5 — 10-effect cascade test',
      jobId: idempotencyKey,
      attemptNumber: 1,
    });

    expect(result.perStepOutcomes.length).toBe(10);
    expect(result.perStepOutcomes.map((s) => s.effectName)).toEqual([
      'cascade_soft_delete_chat_messages',
      'cascade_soft_delete_agent_invocations',
      'accelerate_audit_log_redaction',
      'soft_delete_user_2fa_secrets',
      'delete_user_2fa_recovery_codes',
      'delete_user_2fa_webauthn_credentials',
      'delete_user_trusted_devices',
      'delete_user_2fa_push_subscriptions',
      'delete_user_2fa_email_otp_codes',
      'send_gdpr_completion_email',
    ]);

    // Step 3: TOTP secret soft-deleted (disabled_at SET).
    const [totpRows] = (await harness.conn.execute(
      `SELECT disabled_at FROM user_2fa_secrets WHERE id = ?`,
      [totpSecretId]
    )) as [Array<{ disabled_at: Date | null }>, unknown];
    expect(totpRows[0]!.disabled_at).toBeInstanceOf(Date);

    // Step 4: ALL recovery codes hard-deleted.
    const [recCount] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM user_2fa_recovery_codes WHERE user_id = ?`,
      [subjectUserId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(recCount[0]!.n)).toBe(0);

    // Step 5: ALL webauthn credentials hard-deleted.
    const [webauthnCount] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM user_2fa_webauthn_credentials WHERE user_id = ?`,
      [subjectUserId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(webauthnCount[0]!.n)).toBe(0);

    // Step 6: ALL trusted devices hard-deleted.
    const [trustedCount] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM user_trusted_devices WHERE user_id = ?`,
      [subjectUserId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(trustedCount[0]!.n)).toBe(0);

    // Step 7: push subscription hard-deleted.
    const [pushCount] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM user_2fa_push_subscriptions WHERE user_id = ?`,
      [subjectUserId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(pushCount[0]!.n)).toBe(0);

    // Step 8: ALL email-OTP secret rows hard-deleted.
    const [otpCount] = (await harness.conn.execute(
      `SELECT COUNT(*) AS n FROM user_2fa_email_otp_secrets WHERE user_id = ?`,
      [subjectUserId]
    )) as [Array<{ n: number }>, unknown];
    expect(Number(otpCount[0]!.n)).toBe(0);

    // Step 9: completion email sent.
    expect(mocks.sendGdprCompletionEmail).toHaveBeenCalledTimes(1);

    // Audit trail: 10 per-effect .ok rows + 1 .completed row.
    const [auditRows] = (await harness.conn.execute(
      `SELECT action_type, payload_json FROM audit_log
         WHERE action_type LIKE 'orchestrator.gdpr_erasure.%'
           AND (target_id = ? OR target_type = 'system')
         ORDER BY id ASC`,
      [subjectUserId]
    )) as [Array<{ action_type: string; payload_json: Record<string, unknown> }>, unknown];
    const actionTypes = auditRows.map((r) => r.action_type);
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.soft_delete_user_2fa_secrets.ok');
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.delete_user_2fa_recovery_codes.ok');
    expect(actionTypes).toContain(
      'orchestrator.gdpr_erasure.delete_user_2fa_webauthn_credentials.ok'
    );
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.delete_user_trusted_devices.ok');
    expect(actionTypes).toContain(
      'orchestrator.gdpr_erasure.delete_user_2fa_push_subscriptions.ok'
    );
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.delete_user_2fa_email_otp_codes.ok');
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.completed');

    const completedRow = auditRows.find(
      (r) => r.action_type === 'orchestrator.gdpr_erasure.completed'
    );
    expect(completedRow).toBeDefined();
    expect(completedRow!.payload_json).toMatchObject({
      idempotencyKey,
      totalSteps: 10,
    });
  });
});
