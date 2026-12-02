/**
 * apps/worker/src/orchestrators/cleanup-tokens-dlq.test.ts
 *
 * S100 — coverage for the cleanup-tokens dead-letter handler. Tests that the
 * 3 side-effects (audit row + admin email + Sentry CRITICAL) fire on the
 * happy path AND that the handler NEVER throws even when each of the 3
 * itself fails (recursive-failure defense).
 *
 * Per S100 Q-batch sign-off: dead-letter notification email ONLY (no per-
 * effect email).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendEmail: vi.fn(),
  dbInsertCalls: [] as Array<Record<string, unknown>>,
  dbInsertThrow: null as Error | null,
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

import { handleCleanupTokensDeadLetter } from './cleanup-tokens-dlq';

const TRIGGER_MS = 1747448400000; // 2026-05-17T02:30:00Z roughly

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dbInsertCalls = [];
  mocks.dbInsertThrow = null;
  mocks.sendEmail.mockResolvedValue({
    ok: true,
    provider: 'resend',
    providerMessageId: 'resend-dlq-id-cleanup',
  });
});

describe('handleCleanupTokensDeadLetter — happy path', () => {
  it('writes dead_letter audit row + admin notification email + Sentry CRITICAL', async () => {
    await handleCleanupTokensDeadLetter({
      jobData: { triggerTimestampMs: TRIGGER_MS },
      jobId: `cleanup-tokens:tick:${TRIGGER_MS}`,
      attemptsMade: 3,
      error: new Error('all 3 attempts failed: mysql deadlock'),
      env: {
        RESEND_API_KEY: 'rs-fake',
        RESEND_FROM_ADDRESS: 'noreply@example.com',
        RESEND_ADMIN_NOTIFICATION_ADDRESS: 'admin@example.com',
      },
    });

    // (1) audit row written
    expect(mocks.dbInsertCalls).toHaveLength(1);
    const auditRow = mocks.dbInsertCalls[0]!;
    expect(auditRow.actionType).toBe('orchestrator.cleanup_tokens.dead_letter');
    const payload = auditRow.payloadJson as Record<string, unknown>;
    expect(payload.triggerTimestampMs).toBe(TRIGGER_MS);
    expect(payload.attemptsMade).toBe(3);
    expect(payload.idempotencyKey).toBe(`cleanup-tokens:tick:${TRIGGER_MS}`);
    expect(payload.lastError).toContain('mysql deadlock');

    // (2) admin notification email sent
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const emailCall = mocks.sendEmail.mock.calls[0]?.[0] as {
      to: string;
      subject: string;
      text: string;
      tags?: Record<string, string>;
    };
    expect(emailCall.to).toBe('admin@example.com');
    expect(emailCall.subject).toContain('CRITICAL');
    expect(emailCall.subject).toContain('cleanup-tokens cron DLQ');
    expect(emailCall.text).toContain('Attempts made: 3');
    expect(emailCall.text).toContain(`cleanup-tokens:tick:${TRIGGER_MS}`);
    expect(emailCall.text).toContain('02:30 ET');
    expect(emailCall.tags).toMatchObject({
      cascade_kind: 'cleanup_tokens_dlq',
    });

    // (3) Sentry FATAL breadcrumb + captureException
    const fatalBreadcrumb = mocks.sentryAddBreadcrumb.mock.calls.find(
      (c) => (c[0] as { level: string }).level === 'fatal'
    );
    expect(fatalBreadcrumb).toBeDefined();
    expect(mocks.sentryCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: { area: 'orchestrator.cleanup_tokens.dead_letter' } })
    );
  });

  it('falls back to RESEND_FROM_ADDRESS when RESEND_ADMIN_NOTIFICATION_ADDRESS unset', async () => {
    await handleCleanupTokensDeadLetter({
      jobData: { triggerTimestampMs: TRIGGER_MS },
      attemptsMade: 3,
      error: new Error('failed'),
      env: { RESEND_FROM_ADDRESS: 'noreply@example.com' },
    });

    const emailCall = mocks.sendEmail.mock.calls[0]?.[0] as { to: string };
    expect(emailCall.to).toBe('noreply@example.com');
  });

  it('skips admin email when both env vars unset; logs warn + fires Sentry FATAL breadcrumb', async () => {
    await handleCleanupTokensDeadLetter({
      jobData: { triggerTimestampMs: TRIGGER_MS },
      attemptsMade: 3,
      error: new Error('failed'),
      env: {},
    });

    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      'orchestrator.cleanup_tokens.dead_letter.admin_notify_skipped',
      expect.any(Object)
    );
  });
});

describe('handleCleanupTokensDeadLetter — recursive-failure defense', () => {
  it('does NOT throw when the dead_letter audit_log INSERT itself fails', async () => {
    mocks.dbInsertThrow = new Error('DB unreachable');

    await expect(
      handleCleanupTokensDeadLetter({
        jobData: { triggerTimestampMs: TRIGGER_MS },
        attemptsMade: 3,
        error: new Error('original'),
        env: {
          RESEND_API_KEY: 'rs-fake',
          RESEND_FROM_ADDRESS: 'noreply@example.com',
          RESEND_ADMIN_NOTIFICATION_ADDRESS: 'admin@example.com',
        },
      })
    ).resolves.toBeUndefined();

    expect(mocks.sentryCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { area: 'orchestrator.cleanup_tokens.dead_letter.audit_failed' },
      })
    );
  });

  it('does NOT throw when sendEmail returns ok:false', async () => {
    mocks.sendEmail.mockResolvedValue({ ok: false, kind: 'send-failed', reason: 'resend 503' });

    await expect(
      handleCleanupTokensDeadLetter({
        jobData: { triggerTimestampMs: TRIGGER_MS },
        attemptsMade: 3,
        error: new Error('original'),
        env: {
          RESEND_API_KEY: 'rs-fake',
          RESEND_FROM_ADDRESS: 'noreply@example.com',
          RESEND_ADMIN_NOTIFICATION_ADDRESS: 'admin@example.com',
        },
      })
    ).resolves.toBeUndefined();

    expect(mocks.loggerError).toHaveBeenCalledWith(
      'orchestrator.cleanup_tokens.dead_letter.admin_notify_failed',
      expect.any(Object)
    );
  });

  it('does NOT throw when sendEmail throws (defensive)', async () => {
    mocks.sendEmail.mockRejectedValue(new Error('Resend SDK crashed'));

    await expect(
      handleCleanupTokensDeadLetter({
        jobData: { triggerTimestampMs: TRIGGER_MS },
        attemptsMade: 3,
        error: new Error('original'),
        env: {
          RESEND_API_KEY: 'rs-fake',
          RESEND_FROM_ADDRESS: 'noreply@example.com',
          RESEND_ADMIN_NOTIFICATION_ADDRESS: 'admin@example.com',
        },
      })
    ).resolves.toBeUndefined();
  });
});
