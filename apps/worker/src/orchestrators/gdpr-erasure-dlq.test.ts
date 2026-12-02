/**
 * apps/worker/src/orchestrators/gdpr-erasure-dlq.test.ts
 *
 * S91 — coverage for the GDPR-erasure dead-letter handler. Mirrors S90 +
 * S91 convert-to-client DLQ test shape.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  dbInsertCalls: [] as Array<Record<string, unknown>>,
  dbInsertThrow: null as Error | null,
  sendEmail: vi.fn(),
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
        if (mocks.dbInsertThrow) return Promise.reject(mocks.dbInsertThrow);
        mocks.dbInsertCalls.push(row);
        return Promise.resolve();
      },
    })),
  },
  auditLog: { __proxy: 'auditLog' },
}));

vi.mock('@client/shared', () => ({
  logger: {
    info: (...args: unknown[]) => mocks.loggerInfo(...args),
    warn: (...args: unknown[]) => mocks.loggerWarn(...args),
    error: (...args: unknown[]) => mocks.loggerError(...args),
  },
  sendEmail: (...args: unknown[]) => mocks.sendEmail(...args),
}));

vi.mock('@sentry/node', () => ({
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
}));

import { handleGdprEraseUserDeadLetter } from './gdpr-erasure-dlq';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dbInsertCalls = [];
  mocks.dbInsertThrow = null;
  mocks.sendEmail.mockResolvedValue({ ok: true, providerMessageId: 'admin-g-1' });
});

const baseOpts = () => ({
  jobData: {
    userId: 42,
    triggerTimestampMs: 1747200000000,
    actorUserId: 1,
    confirmedSubjectEmail: 'subject@example.com',
    requestSource: 'gdpr_erasure',
    requestReference: 'auditor ticket #1234',
  },
  jobId: 'gdpr-erasure:42:1747200000000',
  attemptsMade: 3,
  error: new Error('underlying boom'),
});

describe('handleGdprEraseUserDeadLetter', () => {
  it('happy path: writes dead_letter audit + admin email + Sentry FATAL', async () => {
    await handleGdprEraseUserDeadLetter({
      ...baseOpts(),
      env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'admin@example.com' },
    });

    const auditRow = mocks.dbInsertCalls.find(
      (r) => r.actionType === 'orchestrator.gdpr_erasure.dead_letter'
    );
    expect(auditRow).toBeDefined();
    const auditPayload = auditRow!.payloadJson as Record<string, unknown>;
    expect(auditPayload.requestSource).toBe('gdpr_erasure');

    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const sendArg = mocks.sendEmail.mock.calls[0]![0] as Record<string, unknown>;
    expect(sendArg.to).toBe('admin@example.com');
    expect(sendArg.subject).toContain('gdpr-erasure DLQ');

    const fatalBreadcrumb = mocks.sentryAddBreadcrumb.mock.calls.find(
      (c) => (c[0] as { level: string }).level === 'fatal'
    );
    expect(fatalBreadcrumb).toBeDefined();
    expect(mocks.sentryCaptureException).toHaveBeenCalled();
  });

  it('skips email when neither env set + still writes audit + Sentry', async () => {
    await handleGdprEraseUserDeadLetter({ ...baseOpts(), env: {} });
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.dbInsertCalls).toHaveLength(1);
    expect(mocks.sentryCaptureException).toHaveBeenCalled();
  });

  it('never throws when audit insert fails (recursive-failure defense)', async () => {
    mocks.dbInsertThrow = new Error('db down');
    await expect(
      handleGdprEraseUserDeadLetter({
        ...baseOpts(),
        env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'admin@example.com' },
      })
    ).resolves.toBeUndefined();
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('never throws when sendEmail throws', async () => {
    mocks.sendEmail.mockRejectedValueOnce(new Error('sdk fail'));
    await expect(
      handleGdprEraseUserDeadLetter({
        ...baseOpts(),
        env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'admin@example.com' },
      })
    ).resolves.toBeUndefined();
    expect(mocks.sentryCaptureException).toHaveBeenCalled();
  });
});
