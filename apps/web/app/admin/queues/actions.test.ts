/**
 * Unit tests for the S132 admin BullMQ mutation Server Actions.
 *
 * Mocks @/lib/auth-helpers, @/lib/audit-log, @client/shared (partial; preserves
 * ORCHESTRATOR_QUEUE_NAMES + getBullPrefix), bullmq (Queue ctor), ioredis
 * (IORedis ctor), @sentry/nextjs, next/cache.
 *
 * Coverage (~12 cases):
 *   - 4 happy paths (retry / clear / pause / resume)
 *   - Invalid queueName → InvalidQueueNameError (one path)
 *   - Retry: invalid jobId (empty) → InvalidJobIdError
 *   - Retry: jobId not found in Redis → InvalidJobIdError reason='not_found'
 *   - clearFailedJobs: type-to-confirm MISMATCH → InvalidConfirmationError + no Redis ops attempted
 *   - clearFailedJobs: type-to-confirm match (case-insensitive trim) → ok
 *   - clearFailedJobs: drain loop calls queue.clean() repeatedly until empty
 *   - Audit payload defense-in-depth (NO email / token / secret markers)
 *   - Sentry breadcrumb level: WARNING for clearFailedJobs, INFO for others
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks (hoisted before imports under test)
// ---------------------------------------------------------------------------

vi.mock('@/lib/auth-helpers', () => ({
  requireDataStreamAccess: vi.fn(),
}));

vi.mock('@/lib/audit-log', () => ({
  auditLog: vi.fn(),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

import type * as ClientShared from '@client/shared';

vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof ClientShared>();
  return {
    ...actual,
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

// Hoisted queue mock so tests can assert calls + force throws + simulate
// per-call clean() drain results. The factory below returns the same
// `queueMock` for every `new Queue(...)` call, which works for the
// per-test isolation since each test mutates queueMock state in beforeEach.
const queueMocks = vi.hoisted(() => {
  const cleanResults: string[][] = [];
  const queueMock = {
    getJob: vi.fn(),
    getJobCounts: vi.fn(),
    clean: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    close: vi.fn(),
  };
  return { queueMock, cleanResults };
});

vi.mock('bullmq', () => ({
  Queue: vi.fn().mockImplementation(() => queueMocks.queueMock),
}));

// IORedis ctor returns a minimal connection shim with a quit() method.
const ioredisQuit = vi.fn().mockResolvedValue('OK');
vi.mock('ioredis', () => {
  const ctor = vi.fn().mockImplementation(() => ({ quit: ioredisQuit }));
  return { default: ctor };
});

// ---------------------------------------------------------------------------
// Imports under test
// ---------------------------------------------------------------------------

import {
  retryFailedJobAction,
  clearFailedJobsAction,
  pauseQueueAction,
  resumeQueueAction,
} from './actions';

import { requireDataStreamAccess } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import * as Sentry from '@sentry/nextjs';
import { revalidatePath } from 'next/cache';

const founderMock = requireDataStreamAccess as unknown as ReturnType<typeof vi.fn>;
const auditLogMock = auditLog as unknown as ReturnType<typeof vi.fn>;
const revalidatePathMock = revalidatePath as unknown as ReturnType<typeof vi.fn>;
const addBreadcrumbMock = Sentry.addBreadcrumb as unknown as ReturnType<typeof vi.fn>;

const CANONICAL_QUEUE = 'gdpr-erasure';
const FOUNDER_USER = { id: 7, email: 'alex@example.com', name: 'Alex', role: 'founder' as const };

function fd(entries: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.append(k, v);
  return f;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.REDIS_URL = 'redis://localhost:6379/0';
  founderMock.mockResolvedValue(FOUNDER_USER);
  // Reset queueMock methods to default success shapes
  queueMocks.queueMock.getJob.mockReset();
  queueMocks.queueMock.getJobCounts.mockReset().mockResolvedValue({ failed: 0 });
  queueMocks.queueMock.clean.mockReset().mockResolvedValue([]);
  queueMocks.queueMock.pause.mockReset().mockResolvedValue(undefined);
  queueMocks.queueMock.resume.mockReset().mockResolvedValue(undefined);
  queueMocks.queueMock.close.mockReset().mockResolvedValue(undefined);
});

// ---------------------------------------------------------------------------
// Happy paths
// ---------------------------------------------------------------------------

describe('retryFailedJobAction', () => {
  it('retries an existing failed job and writes the audit row', async () => {
    const retry = vi.fn().mockResolvedValue(undefined);
    queueMocks.queueMock.getJob.mockResolvedValue({ id: 'job-1', retry });
    const result = await retryFailedJobAction(
      null,
      fd({ queueName: CANONICAL_QUEUE, jobId: 'job-1' })
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('retry_failed_job');
    if (result.kind !== 'retry_failed_job') return;
    expect(result.queueName).toBe(CANONICAL_QUEUE);
    expect(result.jobId).toBe('job-1');
    expect(retry).toHaveBeenCalledTimes(1);
    expect(auditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'admin.bullmq_queue.retry_failed_job',
        targetType: 'bullmq_queue',
        payload: { queueName: CANONICAL_QUEUE, jobId: 'job-1', actorUserId: FOUNDER_USER.id },
      })
    );
    expect(revalidatePathMock).toHaveBeenCalledWith('/admin/queues');
    const breadcrumb = addBreadcrumbMock.mock.calls[0]![0];
    expect(breadcrumb.level).toBe('info');
  });

  it('rejects an empty jobId via InvalidJobIdError without touching BullMQ', async () => {
    const result = await retryFailedJobAction(
      null,
      fd({ queueName: CANONICAL_QUEUE, jobId: '   ' })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('InvalidJobIdError');
    expect(queueMocks.queueMock.getJob).not.toHaveBeenCalled();
    expect(auditLogMock).not.toHaveBeenCalled();
  });

  it('rejects a missing jobId in Redis via InvalidJobIdError reason=not_found', async () => {
    queueMocks.queueMock.getJob.mockResolvedValue(undefined);
    const result = await retryFailedJobAction(
      null,
      fd({ queueName: CANONICAL_QUEUE, jobId: 'ghost' })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('InvalidJobIdError');
    expect(result.message).toMatch(/not found/i);
    expect(auditLogMock).not.toHaveBeenCalled();
  });
});

describe('clearFailedJobsAction', () => {
  it('clears failed jobs with matching confirmation and writes audit row + WARNING breadcrumb', async () => {
    queueMocks.queueMock.getJobCounts.mockResolvedValue({ failed: 3 });
    queueMocks.queueMock.clean.mockResolvedValueOnce(['j1', 'j2', 'j3']).mockResolvedValueOnce([]);
    const result = await clearFailedJobsAction(
      null,
      fd({ queueName: CANONICAL_QUEUE, confirmationText: CANONICAL_QUEUE })
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('clear_failed_jobs');
    if (result.kind !== 'clear_failed_jobs') return;
    expect(result.failedCountBefore).toBe(3);
    expect(result.jobsCleared).toBe(3);
    expect(queueMocks.queueMock.clean).toHaveBeenCalledTimes(2);
    expect(auditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'admin.bullmq_queue.clear_failed_jobs',
        payload: expect.objectContaining({
          queueName: CANONICAL_QUEUE,
          failedCountBefore: 3,
          jobsCleared: 3,
        }),
      })
    );
    const breadcrumb = addBreadcrumbMock.mock.calls[0]![0];
    expect(breadcrumb.level).toBe('warning');
    expect(breadcrumb.message).toMatch(/audit_log dead_letter rows/);
  });

  it('accepts type-to-confirm case-insensitive trim-normalized', async () => {
    queueMocks.queueMock.getJobCounts.mockResolvedValue({ failed: 0 });
    queueMocks.queueMock.clean.mockResolvedValueOnce([]);
    const result = await clearFailedJobsAction(
      null,
      fd({ queueName: CANONICAL_QUEUE, confirmationText: `  ${CANONICAL_QUEUE.toUpperCase()}  ` })
    );
    expect(result.ok).toBe(true);
  });

  it('rejects mismatched confirmation via InvalidConfirmationError + no Redis ops', async () => {
    const result = await clearFailedJobsAction(
      null,
      fd({ queueName: CANONICAL_QUEUE, confirmationText: 'wrong' })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('InvalidConfirmationError');
    expect(queueMocks.queueMock.getJobCounts).not.toHaveBeenCalled();
    expect(queueMocks.queueMock.clean).not.toHaveBeenCalled();
    expect(auditLogMock).not.toHaveBeenCalled();
  });
});

describe('pauseQueueAction', () => {
  it('pauses the queue and writes an audit row', async () => {
    const result = await pauseQueueAction(null, fd({ queueName: CANONICAL_QUEUE }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('pause_queue');
    expect(queueMocks.queueMock.pause).toHaveBeenCalledTimes(1);
    expect(auditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'admin.bullmq_queue.pause',
        payload: { queueName: CANONICAL_QUEUE, actorUserId: FOUNDER_USER.id },
      })
    );
    const breadcrumb = addBreadcrumbMock.mock.calls[0]![0];
    expect(breadcrumb.level).toBe('info');
  });
});

describe('resumeQueueAction', () => {
  it('resumes the queue and writes an audit row', async () => {
    const result = await resumeQueueAction(null, fd({ queueName: CANONICAL_QUEUE }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('resume_queue');
    expect(queueMocks.queueMock.resume).toHaveBeenCalledTimes(1);
    expect(auditLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'admin.bullmq_queue.resume',
        payload: { queueName: CANONICAL_QUEUE, actorUserId: FOUNDER_USER.id },
      })
    );
  });
});

// ---------------------------------------------------------------------------
// Validation paths
// ---------------------------------------------------------------------------

describe('queue name validation', () => {
  it('rejects a non-canonical queueName via InvalidQueueNameError on every action', async () => {
    for (const action of [
      retryFailedJobAction,
      clearFailedJobsAction,
      pauseQueueAction,
      resumeQueueAction,
    ]) {
      const result = await action(
        null,
        fd({ queueName: 'not-a-real-queue', jobId: 'x', confirmationText: 'not-a-real-queue' })
      );
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.name).toBe('InvalidQueueNameError');
    }
  });
});

// ---------------------------------------------------------------------------
// Defense-in-depth: audit payload contract
// ---------------------------------------------------------------------------

describe('audit payload defense-in-depth', () => {
  it('does NOT echo PII / secret markers in any action payload', async () => {
    queueMocks.queueMock.getJob.mockResolvedValue({ id: 'job-1', retry: vi.fn() });
    queueMocks.queueMock.getJobCounts.mockResolvedValue({ failed: 0 });
    queueMocks.queueMock.clean.mockResolvedValue([]);

    await retryFailedJobAction(null, fd({ queueName: CANONICAL_QUEUE, jobId: 'job-1' }));
    await clearFailedJobsAction(
      null,
      fd({ queueName: CANONICAL_QUEUE, confirmationText: CANONICAL_QUEUE })
    );
    await pauseQueueAction(null, fd({ queueName: CANONICAL_QUEUE }));
    await resumeQueueAction(null, fd({ queueName: CANONICAL_QUEUE }));

    expect(auditLogMock).toHaveBeenCalledTimes(4);
    for (const call of auditLogMock.mock.calls) {
      const payloadJson = JSON.stringify(call[0].payload);
      // Defensive markers — none of these should appear in any payload
      expect(payloadJson).not.toMatch(/token/i);
      expect(payloadJson).not.toMatch(/secret/i);
      expect(payloadJson).not.toMatch(/password/i);
      // Email marker check: payload should NOT carry a raw email; auditReason
      // does (that's the human-readable description, separate from the
      // structured forensic payload).
      expect(payloadJson).not.toContain('@');
    }
  });
});

// ---------------------------------------------------------------------------
// BullMQ failure paths
// ---------------------------------------------------------------------------

describe('BullMQ operation failures', () => {
  it('wraps queue.pause() throw as QueueOperationFailedError', async () => {
    queueMocks.queueMock.pause.mockRejectedValueOnce(new Error('Redis connection refused'));
    const result = await pauseQueueAction(null, fd({ queueName: CANONICAL_QUEUE }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('QueueOperationFailedError');
    expect(result.message).toMatch(/Redis connection refused/);
    expect(auditLogMock).not.toHaveBeenCalled();
  });
});
