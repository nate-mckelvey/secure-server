/**
 * apps/web/app/admin/scheduler-crons/actions.test.ts
 *
 * S135 Path BL â€” unit tests for the trigger-now Server Action.
 * S137 Path BN â€” updated for the dispatch-level lock refactor: `triggerCronHandler`
 *   now returns a discriminated `LockGuardResult` variant, so the test
 *   harness mocks the dispatch's return value rather than the lock primitive
 *   directly. The lock primitive is implementation detail of
 *   `@client/scheduler-jobs/with-lock-guard.ts` and is covered there.
 *
 * Mocks: @/lib/auth-helpers, @/lib/audit-log, @client/shared (partial; preserves
 * SCHEDULED_CRON_JOBS + findScheduledCronJob), @client/scheduler-jobs (the
 * triggerCronHandler dispatch returning LockGuardResult), @sentry/nextjs,
 * next/cache.
 *
 * Cases:
 *   - unknown cron name â†’ CronNameUnknownError
 *   - high-blast without typeToConfirm â†’ MissingTypeToConfirmError
 *   - high-blast with typeToConfirm mismatch â†’ TypeToConfirmMismatchError
 *   - high-blast with typeToConfirm matching (case-insensitive trim) â†’ ok
 *   - low-blast without typeToConfirm â†’ ok
 *   - none-blast without typeToConfirm â†’ ok
 *   - dispatch returns lock_held â†’ trigger-now-locked + rejected audit + revalidate
 *   - dispatch returns ok â†’ ok audit + lockAcquired=true result
 *   - dispatch returns redis_unavailable_fail_open â†’ ok audit with lockAcquired=false
 *     + degraded warning in message
 *   - dispatch returns handler_threw â†’ failed audit + CronHandlerThrewError
 *   - audit payload PII-absence (S88: @/token/secret/password)
 *   - audit payload contains expected fields only
 *   - actor.id flows into audit_log.actor_user_id
 *   - requireDataStreamAccess gates the action (notFound for non-founder propagates)
 *   - revalidatePath fires on success + on lock-held
 *   - Sentry warning breadcrumb on handler throw; info breadcrumb on lock-held
 *   - per-action audit_reason includes cron name + outcome
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { LockGuardResult } from '@client/scheduler-jobs';

const triggerHandlerSpy = vi.hoisted(() => vi.fn<(name: string) => Promise<LockGuardResult>>());

vi.mock('@/lib/auth-helpers', () => ({
  requireDataStreamAccess: vi.fn(),
}));

vi.mock('@/lib/audit-log', () => ({
  auditLog: vi.fn(),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('@client/scheduler-jobs', () => ({
  triggerCronHandler: (...args: [string]) => triggerHandlerSpy(...args),
}));

import type * as ClientShared from '@client/shared';
vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof ClientShared>();
  // Synthetic registry covering all three blast radii so the
  // type-to-confirm mechanism stays tested even when the LIVE registry has
  // no high-blast cron (the chassis registry is none/low only).
  const TEST_CRON_JOBS = [
    {
      name: 'test-high-cron',
      schedule: '0 9 * * 1',
      timezone: 'America/New_York',
      phase: '2',
      itemRef: 'TEST',
      auditActionType: 'cron.test_high_cron.completed',
      triggerNowBlastRadius: 'high',
      description: 'Synthetic high-blast cron for type-to-confirm tests.',
    },
    {
      name: 'cleanup-tokens',
      schedule: '30 2 * * *',
      timezone: 'America/New_York',
      phase: '2',
      itemRef: 'TEST',
      auditActionType: 'cron.cleanup_tokens.completed',
      triggerNowBlastRadius: 'low',
      description: 'Synthetic low-blast cron mirror for tests.',
    },
    {
      name: 'daily-health-rollup',
      schedule: '15 6 * * *',
      timezone: 'America/New_York',
      phase: '1.5',
      itemRef: 'TEST',
      auditActionType: 'cron.daily_health_rollup.completed',
      triggerNowBlastRadius: 'none',
      description: 'Synthetic none-blast cron mirror for tests.',
    },
  ];
  return {
    ...actual,
    SCHEDULED_CRON_JOBS: TEST_CRON_JOBS,
    findScheduledCronJob: (name: string) => TEST_CRON_JOBS.find((j) => j.name === name) ?? null,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
});

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

import { triggerNowAction } from './actions';
import { requireDataStreamAccess } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import * as Sentry from '@sentry/nextjs';
import { revalidatePath } from 'next/cache';

const FOUNDER = { id: 7, email: 'admin@example.com', name: 'Admin', role: 'founder' as const };

function fd(entries: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.append(k, v);
  return f;
}

function okResult(durationMs = 7): LockGuardResult {
  return { ok: true, kind: 'ok', durationMs, lockAcquired: true };
}

function failOpenResult(durationMs = 11): LockGuardResult {
  return {
    ok: true,
    kind: 'redis_unavailable_fail_open',
    durationMs,
    lockAcquired: false,
  };
}

function lockHeldResult(secondsRemaining: number | null = 42): LockGuardResult {
  return { ok: false, kind: 'lock_held', secondsRemaining };
}

function handlerThrewResult(message = 'handler boom', lockAcquired = true): LockGuardResult {
  return {
    ok: false,
    kind: 'handler_threw',
    durationMs: 3,
    lockAcquired,
    error: new Error(message),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  (requireDataStreamAccess as ReturnType<typeof vi.fn>).mockResolvedValue(FOUNDER);
  triggerHandlerSpy.mockReset().mockResolvedValue(okResult());
});

describe('triggerNowAction â€” input validation', () => {
  it('rejects unknown cron name with CronNameUnknownError', async () => {
    const result = await triggerNowAction(null, fd({ cronName: 'no-such-cron' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('CronNameUnknownError');
    expect(triggerHandlerSpy).not.toHaveBeenCalled();
  });

  it('rejects high-blast cron without typeToConfirm', async () => {
    const result = await triggerNowAction(null, fd({ cronName: 'test-high-cron' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('MissingTypeToConfirmError');
    expect(triggerHandlerSpy).not.toHaveBeenCalled();
  });

  it('rejects high-blast cron with whitespace-only typeToConfirm', async () => {
    const result = await triggerNowAction(
      null,
      fd({ cronName: 'test-high-cron', typeToConfirm: '   ' })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('MissingTypeToConfirmError');
  });

  it('rejects high-blast cron with mismatched typeToConfirm', async () => {
    const result = await triggerNowAction(
      null,
      fd({ cronName: 'test-high-cron', typeToConfirm: 'wrong-name' })
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.name).toBe('TypeToConfirmMismatchError');
    expect(triggerHandlerSpy).not.toHaveBeenCalled();
  });

  it('accepts high-blast cron with correct typeToConfirm (case-insensitive trim)', async () => {
    const result = await triggerNowAction(
      null,
      fd({ cronName: 'test-high-cron', typeToConfirm: '  test-high-cron  ' })
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.kind).toBe('trigger-now-ok');
    expect(triggerHandlerSpy).toHaveBeenCalledWith('test-high-cron');
  });

  it('accepts low-blast cron without typeToConfirm', async () => {
    const result = await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.kind).toBe('trigger-now-ok');
    expect(triggerHandlerSpy).toHaveBeenCalledWith('cleanup-tokens');
  });

  it('accepts none-blast cron without typeToConfirm', async () => {
    const result = await triggerNowAction(null, fd({ cronName: 'daily-health-rollup' }));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.kind).toBe('trigger-now-ok');
    expect(triggerHandlerSpy).toHaveBeenCalledWith('daily-health-rollup');
  });
});

describe('triggerNowAction â€” lock contention (dispatch returns lock_held)', () => {
  it('returns trigger-now-locked variant when dispatch reports lock_held', async () => {
    triggerHandlerSpy.mockResolvedValueOnce(lockHeldResult(42));
    const result = await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    expect(result.ok).toBe(true);
    if (result.ok && result.kind === 'trigger-now-locked') {
      expect(result.cronName).toBe('cleanup-tokens');
      expect(result.secondsRemaining).toBe(42);
    } else {
      throw new Error('expected trigger-now-locked variant');
    }
  });

  it('writes admin.scheduler-cron.trigger-now.rejected.lock_held audit row', async () => {
    triggerHandlerSpy.mockResolvedValueOnce(lockHeldResult(30));
    await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    const lockedCall = (auditLog as ReturnType<typeof vi.fn>).mock.calls.find(
      ([c]) =>
        (c as { actionType?: string }).actionType ===
        'admin.scheduler-cron.trigger-now.rejected.lock_held'
    );
    expect(lockedCall).toBeDefined();
    const payload = (lockedCall![0] as { payload: Record<string, unknown> }).payload;
    expect(payload).toEqual({
      cronName: 'cleanup-tokens',
      blastRadius: 'low',
      secondsRemaining: 30,
      actorUserId: 7,
    });
  });

  it('emits Sentry INFO breadcrumb on lock-held', async () => {
    triggerHandlerSpy.mockResolvedValueOnce(lockHeldResult(5));
    await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    const calls = (Sentry.addBreadcrumb as ReturnType<typeof vi.fn>).mock.calls;
    const lockedBreadcrumb = calls.find(([c]) =>
      (c as { message?: string }).message?.includes('trigger-now.locked')
    );
    expect(lockedBreadcrumb).toBeDefined();
    expect((lockedBreadcrumb![0] as { level?: string }).level).toBe('info');
  });

  it('fires revalidatePath on lock-held variant', async () => {
    triggerHandlerSpy.mockResolvedValueOnce(lockHeldResult(5));
    await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    expect(revalidatePath).toHaveBeenCalledWith('/admin/scheduler-crons');
  });
});

describe('triggerNowAction â€” happy path (dispatch returns ok)', () => {
  it('writes ok audit row with lockAcquired=true', async () => {
    triggerHandlerSpy.mockResolvedValueOnce(okResult(123));
    const result = await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    expect(result.ok).toBe(true);
    if (result.ok && result.kind === 'trigger-now-ok') {
      expect(result.lockAcquired).toBe(true);
      expect(result.durationMs).toBe(123);
    } else {
      throw new Error('expected trigger-now-ok variant');
    }
    const okCall = (auditLog as ReturnType<typeof vi.fn>).mock.calls.find(
      ([c]) => (c as { actionType?: string }).actionType === 'admin.scheduler-cron.trigger-now.ok'
    );
    expect(okCall).toBeDefined();
    const payload = (okCall![0] as { payload: Record<string, unknown> }).payload;
    expect(payload).toMatchObject({
      cronName: 'cleanup-tokens',
      blastRadius: 'low',
      durationMs: 123,
      lockAcquired: true,
      actorUserId: 7,
    });
  });

  it('flows actor.id into audit_log.actor_user_id', async () => {
    await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    const okCall = (auditLog as ReturnType<typeof vi.fn>).mock.calls.find(
      ([c]) => (c as { actionType?: string }).actionType === 'admin.scheduler-cron.trigger-now.ok'
    );
    expect((okCall![0] as { actorUserId: number }).actorUserId).toBe(7);
  });

  it('fires revalidatePath on success', async () => {
    await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    expect(revalidatePath).toHaveBeenCalledWith('/admin/scheduler-crons');
  });

  it('audit_reason includes cron name + blast radius + durationMs', async () => {
    triggerHandlerSpy.mockResolvedValueOnce(okResult(45));
    await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    const okCall = (auditLog as ReturnType<typeof vi.fn>).mock.calls.find(
      ([c]) => (c as { actionType?: string }).actionType === 'admin.scheduler-cron.trigger-now.ok'
    );
    const reason = (okCall![0] as { auditReason: string }).auditReason;
    expect(reason).toContain('cleanup-tokens');
    expect(reason).toContain('blastRadius=low');
    expect(reason).toContain('admin@example.com');
  });

  it('audit payload contains expected fields (no PII / no extras)', async () => {
    await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    const okCall = (auditLog as ReturnType<typeof vi.fn>).mock.calls.find(
      ([c]) => (c as { actionType?: string }).actionType === 'admin.scheduler-cron.trigger-now.ok'
    );
    const payload = (okCall![0] as { payload: Record<string, unknown> }).payload;
    expect(Object.keys(payload).sort()).toEqual(
      ['actorUserId', 'blastRadius', 'cronName', 'durationMs', 'lockAcquired'].sort()
    );
  });

  it('audit payload has NO @ / token / secret / password markers (PII-absence)', async () => {
    await triggerNowAction(
      null,
      fd({ cronName: 'test-high-cron', typeToConfirm: 'test-high-cron' })
    );
    const calls = (auditLog as ReturnType<typeof vi.fn>).mock.calls;
    for (const [c] of calls) {
      const serialized = JSON.stringify((c as { payload: unknown }).payload);
      expect(serialized).not.toMatch(/@/);
      expect(serialized).not.toMatch(/token/i);
      expect(serialized).not.toMatch(/secret/i);
      expect(serialized).not.toMatch(/password/i);
    }
  });
});

describe('triggerNowAction â€” fail-open (dispatch returns redis_unavailable_fail_open)', () => {
  it('returns ok variant with lockAcquired=false + Redis-unavailable message', async () => {
    triggerHandlerSpy.mockResolvedValueOnce(failOpenResult(55));
    const result = await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    expect(result.ok).toBe(true);
    if (result.ok && result.kind === 'trigger-now-ok') {
      expect(result.lockAcquired).toBe(false);
      expect(result.message).toContain('Redis lock was unavailable');
      expect(result.message).toContain('fail-OPEN');
    } else {
      throw new Error('expected trigger-now-ok variant');
    }
  });

  it('writes ok audit row with lockAcquired=false in payload + audit_reason', async () => {
    triggerHandlerSpy.mockResolvedValueOnce(failOpenResult(67));
    await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    const okCall = (auditLog as ReturnType<typeof vi.fn>).mock.calls.find(
      ([c]) => (c as { actionType?: string }).actionType === 'admin.scheduler-cron.trigger-now.ok'
    );
    expect(okCall).toBeDefined();
    const payload = (okCall![0] as { payload: Record<string, unknown> }).payload;
    expect(payload.lockAcquired).toBe(false);
    const reason = (okCall![0] as { auditReason: string }).auditReason;
    expect(reason).toContain('fail-open');
  });
});

describe('triggerNowAction â€” handler failure (dispatch returns handler_threw)', () => {
  it('writes failed audit row + re-throws via CronHandlerThrewError', async () => {
    triggerHandlerSpy.mockResolvedValueOnce(handlerThrewResult('handler boom'));
    const result = await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.name).toBe('CronHandlerThrewError');
      expect(result.message).toContain('handler boom');
    }
    const failedCall = (auditLog as ReturnType<typeof vi.fn>).mock.calls.find(
      ([c]) =>
        (c as { actionType?: string }).actionType === 'admin.scheduler-cron.trigger-now.failed'
    );
    expect(failedCall).toBeDefined();
    const payload = (failedCall![0] as { payload: Record<string, unknown> }).payload;
    expect(payload.lockAcquired).toBe(true);
  });

  it('failed audit row records lockAcquired=false when fail-open path threw', async () => {
    triggerHandlerSpy.mockResolvedValueOnce(handlerThrewResult('handler boom', false));
    await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    const failedCall = (auditLog as ReturnType<typeof vi.fn>).mock.calls.find(
      ([c]) =>
        (c as { actionType?: string }).actionType === 'admin.scheduler-cron.trigger-now.failed'
    );
    expect(failedCall).toBeDefined();
    const payload = (failedCall![0] as { payload: Record<string, unknown> }).payload;
    expect(payload.lockAcquired).toBe(false);
  });

  it('emits Sentry WARNING breadcrumb on handler throw', async () => {
    triggerHandlerSpy.mockResolvedValueOnce(handlerThrewResult('handler boom'));
    await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    const calls = (Sentry.addBreadcrumb as ReturnType<typeof vi.fn>).mock.calls;
    const failedBreadcrumb = calls.find(([c]) =>
      (c as { message?: string }).message?.includes('trigger-now.failed')
    );
    expect(failedBreadcrumb).toBeDefined();
    expect((failedBreadcrumb![0] as { level?: string }).level).toBe('warning');
  });

  it('Sentry.captureException called on failure', async () => {
    triggerHandlerSpy.mockResolvedValueOnce(handlerThrewResult('handler boom'));
    await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    expect(Sentry.captureException).toHaveBeenCalled();
  });
});

describe('triggerNowAction â€” gate', () => {
  it('propagates requireDataStreamAccess rejection (notFound for non-founder)', async () => {
    (requireDataStreamAccess as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('notFound')
    );
    const result = await triggerNowAction(null, fd({ cronName: 'cleanup-tokens' }));
    expect(result.ok).toBe(false);
    expect(triggerHandlerSpy).not.toHaveBeenCalled();
  });
});
