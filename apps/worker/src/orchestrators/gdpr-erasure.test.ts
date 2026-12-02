/**
 * apps/worker/src/orchestrators/gdpr-erasure.test.ts
 *
 * S92 — coverage for the back-filled GDPR-erasure orchestrator. All 4
 * effects ACTIVE post-migration 0025 (chat_messages.deleted_at +
 * agent_invocations.deleted_at columns added; closes the S91 element 5
 * defensive schema-gap omission).
 *
 * S99 — extended to 6 effects (carry-96 closes). NEW effects 3 +
 * 4 cover the S98 user_2fa_secrets + user_2fa_recovery_codes tables
 * under Article 17 right-to-erasure. soft_delete_user_2fa_secrets uses
 * disableActiveUser2faSecretByUserId (sets disabled_at) preserving the
 * audit-log + retention semantics; delete_user_2fa_recovery_codes uses
 * deleteAllRecoveryCodesByUserId (hard delete; non-PII rows per Q4).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  dbUpdateResults: [] as Array<unknown>,
  dbUpdateCallIdx: 0,
  dbUpdateCalls: [] as Array<{ table: string }>,
  dbInsertCalls: [] as Array<Record<string, unknown>>,
  sendGdprCompletionEmail: vi.fn(),
  disableActiveUser2faSecretByUserId: vi.fn(),
  deleteAllRecoveryCodesByUserId: vi.fn(),
  deleteAllWebauthnCredentialsByUserId: vi.fn(),
  deleteAllTrustedDevicesByUserId: vi.fn(),
  deleteAllPushSubscriptionsByUserId: vi.fn(),
  deleteAllEmailOtpCodesByUserId: vi.fn(),
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
  sentryCaptureException: vi.fn(),
}));

vi.mock('@client/db', () => ({
  db: {
    select: vi.fn(() => ({
      from: () => ({
        where: () => ({
          __subquery: true,
        }),
      }),
    })),
    update: vi.fn((table: { __proxy: string }) => ({
      set: () => ({
        where: () => {
          const idx = mocks.dbUpdateCallIdx++;
          mocks.dbUpdateCalls.push({ table: table.__proxy });
          return Promise.resolve(mocks.dbUpdateResults[idx] ?? [{ affectedRows: 0 }, []]);
        },
      }),
    })),
    insert: vi.fn(() => ({
      values: (row: Record<string, unknown>) => {
        mocks.dbInsertCalls.push(row);
        return Promise.resolve();
      },
    })),
  },
  auditLog: {
    __proxy: 'auditLog',
    targetType: {},
    targetId: {},
    redactedAt: {},
  },
  chatMessages: {
    __proxy: 'chatMessages',
    chatSessionId: {},
    role: {},
    deletedAt: {},
  },
  chatSessions: {
    __proxy: 'chatSessions',
    id: {},
    ownerUserId: {},
  },
  agentInvocations: {
    __proxy: 'agentInvocations',
    userId: {},
    deletedAt: {},
  },
  and: (...predicates: unknown[]) => ({ __and: predicates }),
  eq: (col: unknown, val: unknown) => ({ __eq: [col, val] }),
  inArray: (col: unknown, val: unknown) => ({ __inArray: [col, val] }),
  isNull: (col: unknown) => ({ __isNull: col }),
  disableActiveUser2faSecretByUserId: (opts: unknown) =>
    mocks.disableActiveUser2faSecretByUserId(opts),
  deleteAllRecoveryCodesByUserId: (userId: unknown) => mocks.deleteAllRecoveryCodesByUserId(userId),
  deleteAllWebauthnCredentialsByUserId: (userId: unknown) =>
    mocks.deleteAllWebauthnCredentialsByUserId(userId),
  deleteAllTrustedDevicesByUserId: (userId: unknown) =>
    mocks.deleteAllTrustedDevicesByUserId(userId),
  deleteAllPushSubscriptionsByUserId: (userId: unknown) =>
    mocks.deleteAllPushSubscriptionsByUserId(userId),
  deleteAllEmailOtpCodesByUserId: (userId: unknown) => mocks.deleteAllEmailOtpCodesByUserId(userId),
}));

vi.mock('@client/shared', () => ({
  logger: {
    info: (...args: unknown[]) => mocks.loggerInfo(...args),
    warn: (...args: unknown[]) => mocks.loggerWarn(...args),
    error: (...args: unknown[]) => mocks.loggerError(...args),
  },
  adminScopedQuery: <T>(_reason: unknown, fn: () => Promise<T> | T) => Promise.resolve(fn()),
}));

vi.mock('@sentry/node', () => ({
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
}));

vi.mock('./_lib/send-gdpr-completion-email', () => ({
  sendGdprCompletionEmail: (opts: unknown) => mocks.sendGdprCompletionEmail(opts),
}));

import { processGdprEraseUserJob } from './gdpr-erasure';
import { GDPR_ERASURE_TOTAL_STEPS, GdprErasureEffectFailedError } from './_lib/gdpr-erasure-errors';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dbUpdateResults = [];
  mocks.dbUpdateCallIdx = 0;
  mocks.dbUpdateCalls = [];
  mocks.dbInsertCalls = [];
  mocks.sendGdprCompletionEmail.mockResolvedValue({ ok: true, providerMessageId: 'resend-g-1' });
  mocks.disableActiveUser2faSecretByUserId.mockResolvedValue({ ok: true, disabledRows: 1 });
  mocks.deleteAllRecoveryCodesByUserId.mockResolvedValue({ ok: true, deletedRows: 10 });
  mocks.deleteAllWebauthnCredentialsByUserId.mockResolvedValue({ ok: true, deletedRows: 0 });
  mocks.deleteAllTrustedDevicesByUserId.mockResolvedValue({ ok: true, deletedRows: 0 });
  mocks.deleteAllPushSubscriptionsByUserId.mockResolvedValue({ ok: true, deletedRows: 0 });
  mocks.deleteAllEmailOtpCodesByUserId.mockResolvedValue({ ok: true, deletedRows: 0 });
});

const baseOpts = () => ({
  userId: 42,
  triggerTimestampMs: 1747200000000,
  actorUserId: 1,
  confirmedSubjectEmail: 'subject@example.com',
  requestSource: 'gdpr_erasure',
  requestReference: 'auditor ticket #1234',
});

describe('processGdprEraseUserJob — happy path (S113 all 10 effects active)', () => {
  it('runs 8 ACTIVE effects + writes per-effect .ok + completed row', async () => {
    // Step 0 chat_messages UPDATE → 7 user-authored messages soft-deleted
    // Step 1 agent_invocations UPDATE → 5 invocations soft-deleted
    // Step 2 audit_log UPDATE → 3 rows redaction-accelerated
    mocks.dbUpdateResults = [
      [{ affectedRows: 7 }, []],
      [{ affectedRows: 5 }, []],
      [{ affectedRows: 3 }, []],
    ];
    // Step 3 (S99) soft_delete_user_2fa_secrets → 1 row affected
    // Step 4 (S99) delete_user_2fa_recovery_codes → 10 rows affected
    mocks.disableActiveUser2faSecretByUserId.mockResolvedValueOnce({
      ok: true,
      disabledRows: 1,
    });
    mocks.deleteAllRecoveryCodesByUserId.mockResolvedValueOnce({
      ok: true,
      deletedRows: 10,
    });
    mocks.deleteAllWebauthnCredentialsByUserId.mockResolvedValueOnce({
      ok: true,
      deletedRows: 2,
    });
    // Step 6 (S103) delete_user_trusted_devices → 3 rows affected
    mocks.deleteAllTrustedDevicesByUserId.mockResolvedValueOnce({
      ok: true,
      deletedRows: 3,
    });
    // Step 7 (S105) delete_user_2fa_push_subscriptions → 4 rows affected
    mocks.deleteAllPushSubscriptionsByUserId.mockResolvedValueOnce({
      ok: true,
      deletedRows: 4,
    });
    // Step 8 (S113) delete_user_2fa_email_otp_codes → 6 rows affected
    mocks.deleteAllEmailOtpCodesByUserId.mockResolvedValueOnce({
      ok: true,
      deletedRows: 6,
    });

    const result = await processGdprEraseUserJob(baseOpts());

    expect(result.idempotencyKey).toBe('gdpr-erasure:42:1747200000000');
    expect(result.perStepOutcomes).toHaveLength(GDPR_ERASURE_TOTAL_STEPS);
    expect(GDPR_ERASURE_TOTAL_STEPS).toBe(10);

    // Step 0: chat_messages soft-delete
    expect(result.perStepOutcomes[0]).toMatchObject({
      stepIdx: 0,
      effectName: 'cascade_soft_delete_chat_messages',
      ok: true,
      rowsAffected: 7,
    });
    // Step 1: agent_invocations soft-delete
    expect(result.perStepOutcomes[1]).toMatchObject({
      stepIdx: 1,
      effectName: 'cascade_soft_delete_agent_invocations',
      ok: true,
      rowsAffected: 5,
    });
    // Step 2: audit_log redaction acceleration
    expect(result.perStepOutcomes[2]).toMatchObject({
      stepIdx: 2,
      effectName: 'accelerate_audit_log_redaction',
      ok: true,
      rowsAffected: 3,
    });
    // S99 — Step 3: soft_delete_user_2fa_secrets
    expect(result.perStepOutcomes[3]).toMatchObject({
      stepIdx: 3,
      effectName: 'soft_delete_user_2fa_secrets',
      ok: true,
      rowsAffected: 1,
    });
    // S99 — Step 4: delete_user_2fa_recovery_codes
    expect(result.perStepOutcomes[4]).toMatchObject({
      stepIdx: 4,
      effectName: 'delete_user_2fa_recovery_codes',
      ok: true,
      rowsAffected: 10,
    });
    // S102 — Step 5: delete_user_2fa_webauthn_credentials
    expect(result.perStepOutcomes[5]).toMatchObject({
      stepIdx: 5,
      effectName: 'delete_user_2fa_webauthn_credentials',
      ok: true,
      rowsAffected: 2,
    });
    // S103 — Step 6: delete_user_trusted_devices
    expect(result.perStepOutcomes[6]).toMatchObject({
      stepIdx: 6,
      effectName: 'delete_user_trusted_devices',
      ok: true,
      rowsAffected: 3,
    });
    // S105 — Step 7: delete_user_2fa_push_subscriptions
    expect(result.perStepOutcomes[7]).toMatchObject({
      stepIdx: 7,
      effectName: 'delete_user_2fa_push_subscriptions',
      ok: true,
      rowsAffected: 4,
    });
    // S113 — Step 8: delete_user_2fa_email_otp_codes
    expect(result.perStepOutcomes[8]).toMatchObject({
      stepIdx: 8,
      effectName: 'delete_user_2fa_email_otp_codes',
      ok: true,
      rowsAffected: 6,
    });
    // Step 9: send_gdpr_completion_email (bumped from step 8 at S113)
    expect(result.perStepOutcomes[9]).toMatchObject({
      stepIdx: 9,
      effectName: 'send_gdpr_completion_email',
      ok: true,
      providerMessageId: 'resend-g-1',
    });

    // Email sent with the pre-redaction confirmedSubjectEmail
    expect(mocks.sendGdprCompletionEmail).toHaveBeenCalledTimes(1);
    const sendCall = mocks.sendGdprCompletionEmail.mock.calls[0]![0] as Record<string, unknown>;
    expect(sendCall.confirmedSubjectEmail).toBe('subject@example.com');

    // S99 — the new helpers were called with the userId
    expect(mocks.disableActiveUser2faSecretByUserId).toHaveBeenCalledTimes(1);
    const disableCall = mocks.disableActiveUser2faSecretByUserId.mock.calls[0]![0] as {
      userId: number;
    };
    expect(disableCall.userId).toBe(42);
    expect(mocks.deleteAllRecoveryCodesByUserId).toHaveBeenCalledTimes(1);
    expect(mocks.deleteAllRecoveryCodesByUserId.mock.calls[0]![0]).toBe(42);
    expect(mocks.deleteAllWebauthnCredentialsByUserId).toHaveBeenCalledTimes(1);
    expect(mocks.deleteAllWebauthnCredentialsByUserId.mock.calls[0]![0]).toBe(42);
    expect(mocks.deleteAllTrustedDevicesByUserId).toHaveBeenCalledTimes(1);
    expect(mocks.deleteAllTrustedDevicesByUserId.mock.calls[0]![0]).toBe(42);
    expect(mocks.deleteAllPushSubscriptionsByUserId).toHaveBeenCalledTimes(1);
    expect(mocks.deleteAllPushSubscriptionsByUserId.mock.calls[0]![0]).toBe(42);

    // Audit rows: 9 per-effect .ok + 1 completed = 10
    const actionTypes = mocks.dbInsertCalls.map((r) => r.actionType);
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.cascade_soft_delete_chat_messages.ok');
    expect(actionTypes).toContain(
      'orchestrator.gdpr_erasure.cascade_soft_delete_agent_invocations.ok'
    );
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.accelerate_audit_log_redaction.ok');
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
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.send_gdpr_completion_email.ok');
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.completed');
    // 10 per-effect .ok rows + 1 .completed row = 11 audit rows total.
    expect(mocks.dbInsertCalls).toHaveLength(11);
  });

  it('S99 LOAD-BEARING: cascade on user with active 2FA + unused codes → disabled_at SET + codes DELETED', async () => {
    mocks.dbUpdateResults = [
      [{ affectedRows: 0 }, []],
      [{ affectedRows: 0 }, []],
      [{ affectedRows: 0 }, []],
    ];
    mocks.disableActiveUser2faSecretByUserId.mockResolvedValueOnce({
      ok: true,
      disabledRows: 1,
    });
    mocks.deleteAllRecoveryCodesByUserId.mockResolvedValueOnce({
      ok: true,
      deletedRows: 10,
    });

    const result = await processGdprEraseUserJob(baseOpts());

    expect(result.perStepOutcomes[3]).toMatchObject({
      effectName: 'soft_delete_user_2fa_secrets',
      ok: true,
      rowsAffected: 1, // The active secret row was flipped to disabled.
    });
    expect(result.perStepOutcomes[4]).toMatchObject({
      effectName: 'delete_user_2fa_recovery_codes',
      ok: true,
      rowsAffected: 10, // All 10 codes deleted.
    });
  });

  it('S99 LOAD-BEARING: idempotency — re-run on already-erased user is a no-op', async () => {
    mocks.dbUpdateResults = [
      [{ affectedRows: 0 }, []],
      [{ affectedRows: 0 }, []],
      [{ affectedRows: 0 }, []],
    ];
    // Already-disabled secret → disabledRows = 0 (WHERE filter matched nothing).
    mocks.disableActiveUser2faSecretByUserId.mockResolvedValueOnce({
      ok: true,
      disabledRows: 0,
    });
    // Already-deleted codes → deletedRows = 0.
    mocks.deleteAllRecoveryCodesByUserId.mockResolvedValueOnce({
      ok: true,
      deletedRows: 0,
    });

    const result = await processGdprEraseUserJob(baseOpts());

    // Cascade still completes cleanly.
    expect(result.perStepOutcomes).toHaveLength(GDPR_ERASURE_TOTAL_STEPS);
    expect(result.perStepOutcomes[3]!.ok).toBe(true);
    expect(result.perStepOutcomes[3]!.rowsAffected).toBe(0);
    expect(result.perStepOutcomes[4]!.ok).toBe(true);
    expect(result.perStepOutcomes[4]!.rowsAffected).toBe(0);

    const actionTypes = mocks.dbInsertCalls.map((r) => r.actionType);
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.completed');
  });

  it('reports rowsAffected=0 when the user has no authored messages or invocations (still completes cleanly)', async () => {
    mocks.dbUpdateResults = [
      [{ affectedRows: 0 }, []],
      [{ affectedRows: 0 }, []],
      [{ affectedRows: 0 }, []],
    ];

    const result = await processGdprEraseUserJob(baseOpts());

    expect(result.perStepOutcomes[0]!.rowsAffected).toBe(0);
    expect(result.perStepOutcomes[1]!.rowsAffected).toBe(0);
    expect(result.perStepOutcomes[2]!.rowsAffected).toBe(0);
    expect(result.perStepOutcomes[5]!.ok).toBe(true);

    const actionTypes = mocks.dbInsertCalls.map((r) => r.actionType);
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.completed');
  });
});

describe('processGdprEraseUserJob — failure paths', () => {
  it('throws GdprErasureEffectFailedError when sendGdprCompletionEmail rejects', async () => {
    mocks.dbUpdateResults = [
      [{ affectedRows: 7 }, []],
      [{ affectedRows: 5 }, []],
      [{ affectedRows: 3 }, []],
    ];
    mocks.sendGdprCompletionEmail.mockRejectedValueOnce(new Error('resend 503'));

    await expect(processGdprEraseUserJob(baseOpts())).rejects.toThrow(GdprErasureEffectFailedError);

    const actionTypes = mocks.dbInsertCalls.map((r) => r.actionType);
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.send_gdpr_completion_email.failed');
    expect(actionTypes).not.toContain('orchestrator.gdpr_erasure.completed');
    expect(mocks.sentryCaptureException).toHaveBeenCalled();
  });

  it('S99 — throws GdprErasureEffectFailedError when soft_delete_user_2fa_secrets fails', async () => {
    mocks.dbUpdateResults = [
      [{ affectedRows: 0 }, []],
      [{ affectedRows: 0 }, []],
      [{ affectedRows: 0 }, []],
    ];
    mocks.disableActiveUser2faSecretByUserId.mockResolvedValueOnce({
      ok: false,
      kind: 'persist_failed',
      error: new Error('mysql lock'),
    });

    await expect(processGdprEraseUserJob(baseOpts())).rejects.toThrow(GdprErasureEffectFailedError);

    const actionTypes = mocks.dbInsertCalls.map((r) => r.actionType);
    expect(actionTypes).toContain('orchestrator.gdpr_erasure.soft_delete_user_2fa_secrets.failed');
    expect(actionTypes).not.toContain('orchestrator.gdpr_erasure.completed');
    // Steps 4 (delete codes) + 5 (email) MUST NOT have run.
    expect(actionTypes).not.toContain(
      'orchestrator.gdpr_erasure.delete_user_2fa_recovery_codes.ok'
    );
    expect(actionTypes).not.toContain('orchestrator.gdpr_erasure.send_gdpr_completion_email.ok');
  });

  it('S99 — throws GdprErasureEffectFailedError when delete_user_2fa_recovery_codes fails', async () => {
    mocks.dbUpdateResults = [
      [{ affectedRows: 0 }, []],
      [{ affectedRows: 0 }, []],
      [{ affectedRows: 0 }, []],
    ];
    mocks.deleteAllRecoveryCodesByUserId.mockResolvedValueOnce({
      ok: false,
      kind: 'persist_failed',
      error: new Error('mysql lock'),
    });

    await expect(processGdprEraseUserJob(baseOpts())).rejects.toThrow(GdprErasureEffectFailedError);

    const actionTypes = mocks.dbInsertCalls.map((r) => r.actionType);
    expect(actionTypes).toContain(
      'orchestrator.gdpr_erasure.delete_user_2fa_recovery_codes.failed'
    );
    expect(actionTypes).not.toContain('orchestrator.gdpr_erasure.completed');
  });
});

describe('processGdprEraseUserJob — audit defense-in-depth', () => {
  it('per-effect .ok payloads EXCLUDE confirmedSubjectEmail (auditor-required field is on the synchronous .started row at Server Action layer)', async () => {
    mocks.dbUpdateResults = [
      [{ affectedRows: 0 }, []],
      [{ affectedRows: 0 }, []],
      [{ affectedRows: 0 }, []],
    ];

    await processGdprEraseUserJob({
      ...baseOpts(),
      confirmedSubjectEmail: 'subject-NEVER-LEAK-here@example.com',
    });

    for (const row of mocks.dbInsertCalls) {
      if (row.actionType === 'orchestrator.gdpr_erasure.completed') continue;
      const serialized = JSON.stringify(row.payloadJson);
      expect(serialized).not.toContain('subject-NEVER-LEAK-here@example.com');
    }
  });
});
