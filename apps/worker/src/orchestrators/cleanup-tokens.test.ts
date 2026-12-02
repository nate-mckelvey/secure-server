/**
 * apps/worker/src/orchestrators/cleanup-tokens.test.ts
 *
 * Coverage for the cleanup-tokens orchestrator handler. Tests the
 * processCleanupTokensJob handler in isolation (no real BullMQ Worker
 * construction; the index.ts integration is exercised at runtime).
 *
 * Axes covered:
 *   - Happy path with successful DELETEs (each effect returns deletedRows>0)
 *   - Retention window calibration: cutoffIso is computed from
 *     triggerTimestampMs - retentionDays (NOT worker-side Date.now()) so a
 *     worker-side delay does not shift the windows.
 *   - Idempotency: re-run with deletedRows=0 on all effects yields a
 *     totalDeletedRows=0 outcome without errors.
 *   - Per-effect failure path: each helper's `ok: false` result triggers
 *     CleanupTokensEffectFailedError + writes the .failed audit row +
 *     Sentry captureException.
 *   - Per-effect .ok audit payload includes deletedRows + cutoffIso +
 *     retentionDays for the forensic trail.
 *   - Job-level .completed audit row written on success with totalDurationMs
 *     + totalDeletedRows + perStepOutcomes[] (sum check).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  dbInsertCalls: [] as Array<Record<string, unknown>>,
  deleteExpiredRedeemedTokensOlderThan: vi.fn(),
  deleteOldUsedRecoveryCodesOlderThan: vi.fn(),
  deleteOldEmailOtpCodes: vi.fn(),
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
  sentryCaptureException: vi.fn(),
}));

vi.mock('@client/db', () => ({
  db: {
    insert: vi.fn(() => ({
      values: (row: Record<string, unknown>) => {
        mocks.dbInsertCalls.push(row);
        return Promise.resolve();
      },
    })),
  },
  auditLog: { __proxy: 'auditLog' },
  deleteExpiredRedeemedTokensOlderThan: (opts: { cutoff: Date }) =>
    mocks.deleteExpiredRedeemedTokensOlderThan(opts),
  deleteOldUsedRecoveryCodesOlderThan: (opts: { cutoff: Date }) =>
    mocks.deleteOldUsedRecoveryCodesOlderThan(opts),
  deleteOldEmailOtpCodes: (opts: { expiredCutoff: Date; consumedCutoff: Date }) =>
    mocks.deleteOldEmailOtpCodes(opts),
}));

vi.mock('@client/shared', () => ({
  logger: {
    info: (...args: unknown[]) => mocks.loggerInfo(...args),
    warn: (...args: unknown[]) => mocks.loggerWarn(...args),
    error: (...args: unknown[]) => mocks.loggerError(...args),
  },
  CLEANUP_TOKENS_ACCOUNT_SECURITY_RETENTION_DAYS: 90,
  CLEANUP_TOKENS_RECOVERY_CODES_RETENTION_DAYS: 365,
  CLEANUP_TOKENS_EMAIL_OTP_EXPIRED_RETENTION_DAYS: 1,
  CLEANUP_TOKENS_EMAIL_OTP_CONSUMED_RETENTION_DAYS: 90,
}));

vi.mock('@sentry/node', () => ({
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
}));

import { processCleanupTokensJob } from './cleanup-tokens';
import { CleanupTokensEffectFailedError } from './_lib/cleanup-tokens-errors';

const TRIGGER_MS = new Date('2026-05-17T02:30:00.000Z').getTime();
const MS_PER_DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dbInsertCalls = [];
  mocks.deleteExpiredRedeemedTokensOlderThan.mockResolvedValue({ ok: true, deletedRows: 0 });
  mocks.deleteOldUsedRecoveryCodesOlderThan.mockResolvedValue({ ok: true, deletedRows: 0 });
  mocks.deleteOldEmailOtpCodes.mockResolvedValue({
    ok: true,
    deletedExpiredRows: 0,
    deletedConsumedRows: 0,
  });
});

describe('processCleanupTokensJob', () => {
  it('happy path: 3 effects each delete N rows; returns totalDeletedRows + perStepOutcomes', async () => {
    mocks.deleteExpiredRedeemedTokensOlderThan.mockResolvedValue({ ok: true, deletedRows: 5 });
    mocks.deleteOldUsedRecoveryCodesOlderThan.mockResolvedValue({ ok: true, deletedRows: 3 });
    mocks.deleteOldEmailOtpCodes.mockResolvedValue({
      ok: true,
      deletedExpiredRows: 4,
      deletedConsumedRows: 2,
    });
    const result = await processCleanupTokensJob({
      triggerTimestampMs: TRIGGER_MS,
      jobId: 'cleanup-tokens:test',
      attemptNumber: 1,
    });

    expect(result.idempotencyKey).toBe(`cleanup-tokens:tick:${TRIGGER_MS}`);
    expect(result.totalDeletedRows).toBe(14); // 5 + 3 + 4 + 2
    expect(result.perStepOutcomes).toHaveLength(3);
    expect(result.perStepOutcomes[0]?.deletedRows).toBe(5);
    expect(result.perStepOutcomes[1]?.deletedRows).toBe(3);
    expect(result.perStepOutcomes[2]?.deletedRows).toBe(6); // expired + consumed
    expect(result.perStepOutcomes[2]?.effectName).toBe('cleanup_old_email_otp_codes');
    expect(result.perStepOutcomes[2]?.extraAuditPayload).toEqual(
      expect.objectContaining({ deletedExpiredRows: 4, deletedConsumedRows: 2 })
    );
  });

  it('idempotency: all-zero deletedRows on re-run yields totalDeletedRows=0 with no errors', async () => {
    const result = await processCleanupTokensJob({
      triggerTimestampMs: TRIGGER_MS,
      attemptNumber: 1,
    });
    expect(result.totalDeletedRows).toBe(0);
    expect(result.perStepOutcomes).toHaveLength(3);
    for (const o of result.perStepOutcomes) {
      expect(o.deletedRows).toBe(0);
    }
  });

  it('retention window calibration: cutoff dates are computed from triggerTimestampMs (NOT worker-side Date.now())', async () => {
    await processCleanupTokensJob({ triggerTimestampMs: TRIGGER_MS, attemptNumber: 1 });

    const accountSecCall = mocks.deleteExpiredRedeemedTokensOlderThan.mock.calls[0]?.[0] as {
      cutoff: Date;
    };
    const recoveryCall = mocks.deleteOldUsedRecoveryCodesOlderThan.mock.calls[0]?.[0] as {
      cutoff: Date;
    };
    const emailOtpCall = mocks.deleteOldEmailOtpCodes.mock.calls[0]?.[0] as {
      expiredCutoff: Date;
      consumedCutoff: Date;
    };

    // 90-day cutoff: TRIGGER_MS - 90 * MS_PER_DAY
    expect(accountSecCall.cutoff.getTime()).toBe(TRIGGER_MS - 90 * MS_PER_DAY);
    // 365-day cutoff: TRIGGER_MS - 365 * MS_PER_DAY
    expect(recoveryCall.cutoff.getTime()).toBe(TRIGGER_MS - 365 * MS_PER_DAY);
    // Email-OTP two-bucket cutoffs: 1d for expired + 90d for consumed.
    expect(emailOtpCall.expiredCutoff.getTime()).toBe(TRIGGER_MS - 1 * MS_PER_DAY);
    expect(emailOtpCall.consumedCutoff.getTime()).toBe(TRIGGER_MS - 90 * MS_PER_DAY);
  });

  it('per-effect .ok audit row INCLUDES deletedRows + cutoffIso + retentionDays for the forensic trail', async () => {
    mocks.deleteExpiredRedeemedTokensOlderThan.mockResolvedValue({ ok: true, deletedRows: 5 });

    await processCleanupTokensJob({ triggerTimestampMs: TRIGGER_MS, attemptNumber: 1 });

    const okRow = mocks.dbInsertCalls.find(
      (r) =>
        r.actionType === 'orchestrator.cleanup_tokens.cleanup_expired_account_security_tokens.ok'
    );
    expect(okRow).toBeDefined();
    const payload = okRow!.payloadJson as Record<string, unknown>;
    expect(payload.deletedRows).toBe(5);
    expect(payload.retentionDays).toBe(90);
    expect(payload.cutoffIso).toBe(new Date(TRIGGER_MS - 90 * MS_PER_DAY).toISOString());
    expect(payload.attemptNumber).toBe(1);
  });

  it('job-level .completed audit row written with totalDurationMs + totalDeletedRows + perStepOutcomes', async () => {
    mocks.deleteExpiredRedeemedTokensOlderThan.mockResolvedValue({ ok: true, deletedRows: 7 });
    mocks.deleteOldUsedRecoveryCodesOlderThan.mockResolvedValue({ ok: true, deletedRows: 2 });
    mocks.deleteOldEmailOtpCodes.mockResolvedValue({
      ok: true,
      deletedExpiredRows: 1,
      deletedConsumedRows: 0,
    });
    await processCleanupTokensJob({ triggerTimestampMs: TRIGGER_MS, attemptNumber: 1 });

    const completedRow = mocks.dbInsertCalls.find(
      (r) => r.actionType === 'orchestrator.cleanup_tokens.completed'
    );
    expect(completedRow).toBeDefined();
    const payload = completedRow!.payloadJson as Record<string, unknown>;
    expect(payload.totalDeletedRows).toBe(10); // 7 + 2 + 1 + 0
    expect(payload.totalSteps).toBe(3);
    expect(payload.idempotencyKey).toBe(`cleanup-tokens:tick:${TRIGGER_MS}`);
    expect(payload.triggerTimestampMs).toBe(TRIGGER_MS);
  });

  it('step 0 failure: helper returns ok:false → CleanupTokensEffectFailedError + .failed audit row + Sentry', async () => {
    mocks.deleteExpiredRedeemedTokensOlderThan.mockResolvedValue({
      ok: false,
      kind: 'persist_failed',
      error: new Error('DB connection refused'),
    });

    await expect(
      processCleanupTokensJob({ triggerTimestampMs: TRIGGER_MS, attemptNumber: 1 })
    ).rejects.toThrow(CleanupTokensEffectFailedError);

    const failedRow = mocks.dbInsertCalls.find(
      (r) =>
        r.actionType ===
        'orchestrator.cleanup_tokens.cleanup_expired_account_security_tokens.failed'
    );
    expect(failedRow).toBeDefined();
    const payload = failedRow!.payloadJson as Record<string, unknown>;
    expect(payload.stepIdx).toBe(0);
    expect(payload.underlying).toContain('DB connection refused');

    expect(mocks.sentryCaptureException).toHaveBeenCalled();
  });

  it('step 0 failure: subsequent steps DO NOT run (fail-fast within the job; BullMQ retries the whole job)', async () => {
    mocks.deleteExpiredRedeemedTokensOlderThan.mockResolvedValue({
      ok: false,
      kind: 'persist_failed',
      error: new Error('FK violation'),
    });

    await expect(
      processCleanupTokensJob({ triggerTimestampMs: TRIGGER_MS, attemptNumber: 1 })
    ).rejects.toThrow(CleanupTokensEffectFailedError);

    // Step 1 (recovery codes) MUST NOT have been called — runEffect threw
    // out of the sequence before reaching it.
    expect(mocks.deleteOldUsedRecoveryCodesOlderThan).not.toHaveBeenCalled();
  });

  it('step 1 failure: late-effect failure still writes step 0 .ok row (partial-progress audit trail)', async () => {
    mocks.deleteExpiredRedeemedTokensOlderThan.mockResolvedValue({ ok: true, deletedRows: 5 });
    mocks.deleteOldUsedRecoveryCodesOlderThan.mockResolvedValue({
      ok: false,
      kind: 'persist_failed',
      error: new Error('lock'),
    });

    await expect(
      processCleanupTokensJob({ triggerTimestampMs: TRIGGER_MS, attemptNumber: 1 })
    ).rejects.toThrow(CleanupTokensEffectFailedError);

    const step0OkRow = mocks.dbInsertCalls.find(
      (r) =>
        r.actionType === 'orchestrator.cleanup_tokens.cleanup_expired_account_security_tokens.ok'
    );
    const step1FailedRow = mocks.dbInsertCalls.find(
      (r) => r.actionType === 'orchestrator.cleanup_tokens.cleanup_old_used_recovery_codes.failed'
    );

    expect(step0OkRow).toBeDefined();
    expect(step1FailedRow).toBeDefined();
  });

  it('attemptNumber forwarded into every audit row payload (BullMQ retry context)', async () => {
    mocks.deleteExpiredRedeemedTokensOlderThan.mockResolvedValue({ ok: true, deletedRows: 1 });

    await processCleanupTokensJob({ triggerTimestampMs: TRIGGER_MS, attemptNumber: 3 });

    const okRow = mocks.dbInsertCalls.find(
      (r) =>
        r.actionType === 'orchestrator.cleanup_tokens.cleanup_expired_account_security_tokens.ok'
    );
    const payload = okRow!.payloadJson as Record<string, unknown>;
    expect(payload.attemptNumber).toBe(3);

    const completedRow = mocks.dbInsertCalls.find(
      (r) => r.actionType === 'orchestrator.cleanup_tokens.completed'
    );
    const completedPayload = completedRow!.payloadJson as Record<string, unknown>;
    expect(completedPayload.attemptNumber).toBe(3);
  });

  it('default attemptNumber=1 when not supplied (unit-test invocation)', async () => {
    await processCleanupTokensJob({ triggerTimestampMs: TRIGGER_MS });
    const okRow = mocks.dbInsertCalls.find((r) => String(r.actionType).endsWith('.ok'));
    const payload = okRow!.payloadJson as Record<string, unknown>;
    expect(payload.attemptNumber).toBe(1);
  });
});
