/**
 * apps/worker/src/orchestrators/_lib/dlq-handler-factory.test.ts
 *
 * S121 — coverage for `createDeadLetterHandler`. Tests the shared
 * invariants (audit row + admin email + Sentry FATAL) ONCE for all 7
 * consumers, plus the recursive-failure defense + the 4 distinct
 * resolveTarget variant shapes (typed+actor / typed+null-actor /
 * sentinel-system-null / polymorphic-pass-through).
 *
 * The existing 7 per-queue DLQ unit test files (close-cascade-dlq.test.ts,
 * convert-to-client-dlq.test.ts, gdpr-erasure-dlq.test.ts,
 * reengage-prospect-dlq.test.ts, cleanup-tokens-dlq.test.ts,
 * delivery-dispatch-dlq.test.ts, process-brand-os-validation-dlq.test.ts)
 * remain unchanged + still exercise each handler's external contract.
 * This file's role is to harden the SHARED factory invariants so that
 * any future per-queue clone gets the contract for free.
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

import {
  createDeadLetterHandler,
  DLQ_HANDLER_FACTORY_VERSION,
  type DeadLetterHandlerConfig,
} from './dlq-handler-factory';

interface SyntheticJobData {
  thingId: number;
  actorUserId: number | null;
  extraField: string;
}

function buildSyntheticConfig(
  overrides: Partial<DeadLetterHandlerConfig<SyntheticJobData>> = {}
): DeadLetterHandlerConfig<SyntheticJobData> {
  return {
    area: 'orchestrator.synthetic.dead_letter',
    actionType: 'orchestrator.synthetic.dead_letter',
    sentryCategory: 'orchestrator.synthetic',
    resolveTarget: (jobData) => ({
      targetType: 'thing',
      targetId: jobData.thingId,
      actorUserId: jobData.actorUserId,
    }),
    buildIdempotencyKey: (jobData) => `synthetic:thing:${jobData.thingId}`,
    buildPayload: ({ jobData, idempotencyKey, jobId, attemptsMade, lastError }) => ({
      idempotencyKey,
      thingId: jobData.thingId,
      extraField: jobData.extraField,
      jobId,
      attemptsMade,
      lastError,
    }),
    buildEmailSubject: (jobData) => `[CRITICAL] synthetic DLQ: thing #${jobData.thingId}`,
    buildEmailBody: ({ jobData, idempotencyKey, attemptsMade, lastError }) =>
      [
        `[CRITICAL] synthetic dead-lettered.`,
        `Thing: #${jobData.thingId}`,
        `Idempotency: ${idempotencyKey}`,
        `Attempts: ${attemptsMade}`,
        `Last error: ${lastError}`,
      ].join('\n'),
    buildEmailTags: (jobData, idempotencyKey) => ({
      cascade_idempotency_key: idempotencyKey.replace(/[^a-zA-Z0-9_-]/g, '_'),
      cascade_kind: 'synthetic_dlq',
      thing_id: String(jobData.thingId),
    }),
    buildLoggerFields: (jobData) => ({ thing_id: jobData.thingId }),
    buildSentryExtra: (jobData) => ({ thingId: jobData.thingId }),
    buildAuditReason: ({ jobData, attemptsMade, lastError }) =>
      `Synthetic dead-lettered for thing ${jobData.thingId} after ${attemptsMade} attempts: ${lastError}`,
    ...overrides,
  };
}

const baseOpts = () => ({
  jobData: { thingId: 42, actorUserId: 1, extraField: 'hello' },
  jobId: 'synthetic:thing:42',
  attemptsMade: 3,
  error: new Error('underlying boom'),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dbInsertCalls = [];
  mocks.dbInsertThrow = null;
  mocks.sendEmail.mockResolvedValue({
    ok: true,
    provider: 'resend',
    providerMessageId: 'resend-fake-1',
  });
});

describe('DLQ_HANDLER_FACTORY_VERSION', () => {
  it('exports DLQ_HANDLER_FACTORY_VERSION = 1', () => {
    expect(DLQ_HANDLER_FACTORY_VERSION).toBe(1);
  });
});

describe('createDeadLetterHandler — happy path (audit + email + Sentry FATAL)', () => {
  it('writes audit row + admin email + Sentry FATAL breadcrumb + captureException with correct shape', async () => {
    const handler = createDeadLetterHandler(buildSyntheticConfig());
    await handler({
      ...baseOpts(),
      env: {
        RESEND_API_KEY: 'rs-fake',
        RESEND_FROM_ADDRESS: 'noreply@example.com',
        RESEND_ADMIN_NOTIFICATION_ADDRESS: 'admin@example.com',
      },
    });

    // (1) audit row written with correct shape
    expect(mocks.dbInsertCalls).toHaveLength(1);
    const auditRow = mocks.dbInsertCalls[0]!;
    expect(auditRow.actionType).toBe('orchestrator.synthetic.dead_letter');
    expect(auditRow.targetType).toBe('thing');
    expect(auditRow.targetId).toBe(42);
    expect(auditRow.actorUserId).toBe(1);
    expect(auditRow.auditReason).toContain('Synthetic dead-lettered for thing 42');
    const payload = auditRow.payloadJson as Record<string, unknown>;
    expect(payload.idempotencyKey).toBe('synthetic:thing:42');
    expect(payload.thingId).toBe(42);
    expect(payload.extraField).toBe('hello');
    expect(payload.attemptsMade).toBe(3);
    expect(payload.lastError).toContain('underlying boom');

    // (2) admin email sent
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const emailCall = mocks.sendEmail.mock.calls[0]?.[0] as {
      to: string;
      subject: string;
      text: string;
      tags?: Record<string, string>;
    };
    expect(emailCall.to).toBe('admin@example.com');
    expect(emailCall.subject).toBe('[CRITICAL] synthetic DLQ: thing #42');
    expect(emailCall.text).toContain('Thing: #42');
    expect(emailCall.text).toContain('Attempts: 3');
    expect(emailCall.tags).toMatchObject({
      cascade_kind: 'synthetic_dlq',
      thing_id: '42',
    });

    // (3) Sentry FATAL breadcrumb + captureException with area tag
    const fatalBreadcrumb = mocks.sentryAddBreadcrumb.mock.calls.find(
      (c) => (c[0] as { level: string }).level === 'fatal'
    );
    expect(fatalBreadcrumb).toBeDefined();
    expect(mocks.sentryCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: { area: 'orchestrator.synthetic.dead_letter' } })
    );
  });

  it('falls back to RESEND_FROM_ADDRESS when RESEND_ADMIN_NOTIFICATION_ADDRESS unset', async () => {
    const handler = createDeadLetterHandler(buildSyntheticConfig());
    await handler({
      ...baseOpts(),
      env: { RESEND_FROM_ADDRESS: 'noreply@example.com' },
    });
    const emailCall = mocks.sendEmail.mock.calls[0]?.[0] as { to: string };
    expect(emailCall.to).toBe('noreply@example.com');
  });
});

describe('createDeadLetterHandler — empty env (skip email cleanly, still write audit + Sentry)', () => {
  it('skips admin email when neither env is set; audit STILL written; Sentry FATAL breadcrumb mentions SKIPPED', async () => {
    const handler = createDeadLetterHandler(buildSyntheticConfig());
    await handler({ ...baseOpts(), env: {} });

    // Audit row STILL written
    expect(mocks.dbInsertCalls).toHaveLength(1);
    // Email NOT called
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    // Sentry FATAL breadcrumb mentions SKIPPED
    const fatalCalls = mocks.sentryAddBreadcrumb.mock.calls.filter(
      (c) => (c[0] as { level: string }).level === 'fatal'
    );
    expect(fatalCalls.some((c) => (c[0] as { message: string }).message.includes('SKIPPED'))).toBe(
      true
    );
    // Logger warn fired
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      'orchestrator.synthetic.dead_letter.admin_notify_skipped',
      expect.any(Object)
    );
  });
});

describe('createDeadLetterHandler — recursive-failure defense (NEVER throws)', () => {
  it('audit insert throws → handler continues; admin email still fires; Sentry captures <area>.audit_failed', async () => {
    mocks.dbInsertThrow = new Error('mysql: connection refused');
    const handler = createDeadLetterHandler(buildSyntheticConfig());

    await expect(
      handler({
        ...baseOpts(),
        env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'admin@example.com' },
      })
    ).resolves.toBeUndefined();

    // Admin email STILL sent
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    // Sentry captures the audit_failed event with the correct sub-tag
    const auditFailedCapture = mocks.sentryCaptureException.mock.calls.find(
      (c) =>
        (c[1] as { tags?: { area?: string } })?.tags?.area ===
        'orchestrator.synthetic.dead_letter.audit_failed'
    );
    expect(auditFailedCapture).toBeDefined();
  });

  it('sendEmail returns ok:false → handler continues; Sentry captures <area>.admin_notify_failed', async () => {
    mocks.sendEmail.mockResolvedValue({
      ok: false,
      provider: 'resend',
      kind: 'send-failed',
      error: new Error('Resend 503'),
    });
    const handler = createDeadLetterHandler(buildSyntheticConfig());

    await expect(
      handler({
        ...baseOpts(),
        env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'admin@example.com' },
      })
    ).resolves.toBeUndefined();

    // Audit still written
    expect(mocks.dbInsertCalls).toHaveLength(1);
    // Sentry captures admin_notify_failed
    const notifyFailedCapture = mocks.sentryCaptureException.mock.calls.find(
      (c) =>
        (c[1] as { tags?: { area?: string } })?.tags?.area ===
        'orchestrator.synthetic.dead_letter.admin_notify_failed'
    );
    expect(notifyFailedCapture).toBeDefined();
  });

  it('sendEmail unexpectedly throws → handler continues; Sentry captures <area>.admin_notify_threw', async () => {
    mocks.sendEmail.mockRejectedValue(new Error('Resend SDK crashed'));
    const handler = createDeadLetterHandler(buildSyntheticConfig());

    await expect(
      handler({
        ...baseOpts(),
        env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'admin@example.com' },
      })
    ).resolves.toBeUndefined();

    const notifyThrewCapture = mocks.sentryCaptureException.mock.calls.find(
      (c) =>
        (c[1] as { tags?: { area?: string } })?.tags?.area ===
        'orchestrator.synthetic.dead_letter.admin_notify_threw'
    );
    expect(notifyThrewCapture).toBeDefined();
  });

  it('handler never throws under ANY combination of internal failures (audit fails + email throws)', async () => {
    mocks.dbInsertThrow = new Error('db down');
    mocks.sendEmail.mockRejectedValue(new Error('resend down (recursive)'));
    const handler = createDeadLetterHandler(buildSyntheticConfig());

    await expect(
      handler({
        ...baseOpts(),
        env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'admin@example.com' },
      })
    ).resolves.toBeUndefined();

    // Sentry sees the original error via captureException (3rd side-effect)
    const originalCapture = mocks.sentryCaptureException.mock.calls.find(
      (c) =>
        (c[1] as { tags?: { area?: string } })?.tags?.area === 'orchestrator.synthetic.dead_letter'
    );
    expect(originalCapture).toBeDefined();
  });
});

describe('createDeadLetterHandler — resolveTarget variant shapes (4 distinct cases)', () => {
  it('typed-id + actor variant: audit row carries explicit actorUserId (close-cascade / gdpr-erasure shape)', async () => {
    const handler = createDeadLetterHandler(buildSyntheticConfig());
    await handler({ ...baseOpts(), env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'a@x.io' } });
    const auditRow = mocks.dbInsertCalls[0]!;
    expect(auditRow.actorUserId).toBe(1);
    expect(auditRow.targetType).toBe('thing');
    expect(auditRow.targetId).toBe(42);
  });

  it('typed-id without actor variant: actorUserId is null (delivery-dispatch shape)', async () => {
    const handler = createDeadLetterHandler(
      buildSyntheticConfig({
        resolveTarget: (jobData) => ({
          targetType: 'service_order',
          targetId: jobData.thingId,
          actorUserId: null,
        }),
      })
    );
    await handler({
      jobData: { thingId: 99, actorUserId: null, extraField: 'pattern' },
      attemptsMade: 3,
      error: new Error('boom'),
      env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'a@x.io' },
    });
    const auditRow = mocks.dbInsertCalls[0]!;
    expect(auditRow.actorUserId).toBeNull();
    expect(auditRow.targetType).toBe('service_order');
    expect(auditRow.targetId).toBe(99);
  });

  it('sentinel system/null variant: targetType=system + targetId=null + actorUserId=null (cleanup-tokens shape)', async () => {
    const handler = createDeadLetterHandler(
      buildSyntheticConfig({
        resolveTarget: () => ({
          targetType: 'system',
          targetId: null,
          actorUserId: null,
        }),
      })
    );
    await handler({
      jobData: { thingId: 0, actorUserId: null, extraField: 'tick' },
      attemptsMade: 3,
      error: new Error('boom'),
      env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'a@x.io' },
    });
    const auditRow = mocks.dbInsertCalls[0]!;
    expect(auditRow.targetType).toBe('system');
    expect(auditRow.targetId).toBeNull();
    expect(auditRow.actorUserId).toBeNull();
  });

  it('polymorphic pass-through variant: targetType from jobData (brand-os-validation shape)', async () => {
    interface PolyJobData {
      targetType: string;
      targetId: number;
    }
    const handler = createDeadLetterHandler<PolyJobData>({
      area: 'orchestrator.poly.dead_letter',
      actionType: 'orchestrator.poly.dead_letter',
      sentryCategory: 'orchestrator.poly',
      resolveTarget: (jobData) => ({
        targetType: jobData.targetType,
        targetId: jobData.targetId,
        actorUserId: null,
      }),
      buildIdempotencyKey: (jobData) => `poly:${jobData.targetType}:${jobData.targetId}`,
      buildPayload: ({ jobData, idempotencyKey, jobId, attemptsMade, lastError }) => ({
        idempotencyKey,
        targetType: jobData.targetType,
        targetId: jobData.targetId,
        jobId,
        attemptsMade,
        lastError,
      }),
      buildEmailSubject: (jobData) =>
        `[CRITICAL] poly DLQ: ${jobData.targetType} #${jobData.targetId}`,
      buildEmailBody: ({ idempotencyKey }) => `dlq ${idempotencyKey}`,
      buildEmailTags: (jobData) => ({
        cascade_kind: 'poly_dlq',
        target_type: jobData.targetType,
        target_id: String(jobData.targetId),
      }),
      buildLoggerFields: (jobData) => ({
        target_type: jobData.targetType,
        target_id: jobData.targetId,
      }),
      buildSentryExtra: (jobData) => ({
        targetType: jobData.targetType,
        targetId: jobData.targetId,
      }),
      buildAuditReason: ({ jobData }) =>
        `Poly dead-lettered for ${jobData.targetType} ${jobData.targetId}`,
    });
    await handler({
      jobData: { targetType: 'client', targetId: 314 },
      attemptsMade: 3,
      error: new Error('boom'),
      env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'a@x.io' },
    });
    const auditRow = mocks.dbInsertCalls[0]!;
    expect(auditRow.targetType).toBe('client');
    expect(auditRow.targetId).toBe(314);
  });
});

describe('createDeadLetterHandler — config shape invariants', () => {
  it('area tag in Sentry captureException matches config.area verbatim', async () => {
    const handler = createDeadLetterHandler(
      buildSyntheticConfig({ area: 'orchestrator.custom_area.dead_letter' })
    );
    await handler({
      ...baseOpts(),
      env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'a@x.io' },
    });
    expect(mocks.sentryCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { area: 'orchestrator.custom_area.dead_letter' },
      })
    );
  });

  it('actionType in audit row matches config.actionType verbatim', async () => {
    const handler = createDeadLetterHandler(
      buildSyntheticConfig({ actionType: 'orchestrator.custom_action.dead_letter' })
    );
    await handler({
      ...baseOpts(),
      env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'a@x.io' },
    });
    expect(mocks.dbInsertCalls[0]?.actionType).toBe('orchestrator.custom_action.dead_letter');
  });

  it('buildPayload extras + buildEmailTags extras pass through verbatim (factory does not filter)', async () => {
    const handler = createDeadLetterHandler(
      buildSyntheticConfig({
        buildPayload: ({ idempotencyKey, jobId, attemptsMade, lastError }) => ({
          idempotencyKey,
          jobId,
          attemptsMade,
          lastError,
          customExtra: 'verbatim',
          sunkCostUsd: 1.85,
        }),
        buildEmailTags: () => ({
          cascade_kind: 'custom_dlq',
          custom_tag: 'verbatim',
        }),
      })
    );
    await handler({
      ...baseOpts(),
      env: { RESEND_ADMIN_NOTIFICATION_ADDRESS: 'a@x.io' },
    });
    const payload = mocks.dbInsertCalls[0]?.payloadJson as Record<string, unknown>;
    expect(payload.customExtra).toBe('verbatim');
    expect(payload.sunkCostUsd).toBe(1.85);
    const emailCall = mocks.sendEmail.mock.calls[0]?.[0] as {
      tags: Record<string, string>;
    };
    expect(emailCall.tags.custom_tag).toBe('verbatim');
    expect(emailCall.tags.cascade_kind).toBe('custom_dlq');
  });
});
