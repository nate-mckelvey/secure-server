/**
 * Unit tests for the S89 admin Server Actions (users — THIRD mutation extension
 * over the canonical S80 first-mutation pattern; FIRST mutation surface over a
 * user-scoped [US] table family; FOURTH data point for the S80 first-mutation
 * pattern; SECOND data point for the S88 legal/compliance audit-log defense-
 * in-depth layer extended to GDPR/CCPA semantics).
 *
 * Mocks @client/db (db.select/update chains + users table proxy + eq),
 * @/lib/auth-helpers, @/lib/audit-log, @client/shared (logger +
 * adminScopedQuery), @sentry/nextjs, and next/cache.
 *
 * Coverage (~26 cases):
 *   - 2 happy paths (soft_delete / un_soft_delete) — audit + warning-level
 *     breadcrumb + revalidates list + detail
 *   - 2 invalid-state-transition rejections (one per action)
 *   - 2 user-not-found rejections (one per action)
 *   - 2 invalid-requestSource rejections (empty + bogus + 'other')
 *   - 1 missing-requestReference rejection (empty / whitespace / 3-char)
 *   - 1 boundary case (exactly 4 trimmed chars accepted)
 *   - 2 self-protection rejections (NEW S89; one per action)
 *   - 2 founder-protection rejections (NEW S89; one per action)
 *   - 1 invalid userId rejection (zero / non-numeric / negative)
 *   - 1 founder gate propagation
 *   - audit-log defense-in-depth (INCLUDES userEmail; EXCLUDES name / role /
 *     image / emailVerified / createdAt)
 *   - 8 error class smoke
 */

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks (hoisted before imports under test)
// ---------------------------------------------------------------------------

vi.mock('@/lib/auth-helpers', () => ({
  requireFounder: vi.fn(),
}));

vi.mock('@/lib/audit-log', () => ({
  auditLog: vi.fn(),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

// S91 — hoisted mock for enqueueGdprEraseUser (the Server Action under test
// imports it from @client/shared; we override the spread).
const sharedMocks = vi.hoisted(() => ({
  enqueueGdprEraseUser: vi.fn<(opts: unknown) => Promise<string>>(),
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
    adminScopedQuery: <T>(_reason: unknown, fn: () => Promise<T> | T) => Promise.resolve(fn()),
    enqueueGdprEraseUser: sharedMocks.enqueueGdprEraseUser,
  };
});

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

// db.select(...).from(...).where(...).limit(...) → returns dbSelectChain.rows
// db.update(...).set(...).where(...) → returns a resolved Promise<undefined>
const dbSelectChain = {
  rows: [] as Array<Record<string, unknown>>,
};

vi.mock('@client/db', () => ({
  db: {
    select: vi.fn(() => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(dbSelectChain.rows),
        }),
      }),
    })),
    update: vi.fn(() => ({
      set: () => ({
        where: () => Promise.resolve(undefined),
      }),
    })),
  },
  users: {
    id: {},
    email: {},
    role: {},
    deletedAt: {},
    updatedAt: {},
    sessionVersionBumpedAt: {},
  },
  eq: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Imports under test
// ---------------------------------------------------------------------------

import {
  softDeleteUserAction,
  unsoftDeleteUserAction,
  gdprEraseUserWithCascadeAction,
  forceReauthAction,
} from './actions';
import {
  UserNotFoundError,
  InvalidUserIdError,
  InvalidUserDeleteTransitionError,
  InvalidErasureRequestSourceError,
  MissingRequestReferenceError,
  UserUpdateFailedError,
  SelfDeleteForbiddenError,
  FounderDeleteForbiddenError,
  UserNotSoftDeletedError,
  UserSoftDeletedForReauthError,
  InvalidReauthRequestSourceError,
  ForceReauthUpdateFailedError,
} from './_lib/action-types';

import { requireFounder } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

const mockedRequireFounder = requireFounder as unknown as Mock;
const mockedAuditLog = auditLog as unknown as Mock;
const mockedRevalidate = revalidatePath as unknown as Mock;
const mockedAddBreadcrumb = (Sentry as unknown as { addBreadcrumb: Mock }).addBreadcrumb;
const mockedCaptureException = (Sentry as unknown as { captureException: Mock }).captureException;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const founder = {
  id: 1,
  email: 'alex@example.com',
  name: 'Alex',
  role: 'founder' as const,
};

function fd(entries: Record<string, string>): FormData {
  const formData = new FormData();
  for (const [k, v] of Object.entries(entries)) {
    formData.set(k, v);
  }
  return formData;
}

function makeUserRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 42,
    email: 'target@example.com',
    name: 'Target User PII Name DO NOT LEAK',
    role: 'client_user' as const,
    googleSsoId: null,
    image: 'https://leak-this-NOT.example.com/avatar-PII.png',
    emailVerified: new Date('2026-01-01T00:00:00.000Z'),
    deletedAt: null as Date | null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

const VALID_REQUEST_REFERENCE =
  'user emailed support@example.com 2026-05-15 requesting GDPR erasure';

beforeEach(() => {
  vi.clearAllMocks();
  dbSelectChain.rows = [];
  mockedRequireFounder.mockResolvedValue(founder);
});

// ---------------------------------------------------------------------------
// softDeleteUserAction
// ---------------------------------------------------------------------------

describe('softDeleteUserAction', () => {
  it('happy path: null → now(); audits + warning-level breadcrumb + revalidates both paths', async () => {
    dbSelectChain.rows = [makeUserRow({ deletedAt: null })];

    const result = await softDeleteUserAction(
      null,
      fd({
        userId: '42',
        requestSource: 'gdpr_erasure',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('soft_delete_transition');
    if (result.kind !== 'soft_delete_transition') return;
    expect(result.transitionKind).toBe('soft_delete');
    expect(result.userId).toBe(42);
    expect(result.fromDeletedAt).toBeNull();
    expect(result.toDeletedAt).not.toBeNull();
    expect(result.requestSource).toBe('gdpr_erasure');

    expect(mockedAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'admin.user.soft_deleted',
        actorUserId: founder.id,
        targetType: 'user',
        targetId: 42,
        payload: expect.objectContaining({
          transitionKind: 'soft_delete',
          fromDeletedAt: null,
          userId: 42,
          userEmail: 'target@example.com',
          requestSource: 'gdpr_erasure',
          requestReference: VALID_REQUEST_REFERENCE,
        }),
      })
    );

    expect(mockedAddBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'admin.user',
        level: 'warning',
      })
    );

    expect(mockedRevalidate).toHaveBeenCalledWith('/admin/users');
    expect(mockedRevalidate).toHaveBeenCalledWith('/admin/users/42');
  });

  it('rejects when user is already soft-deleted (state machine guard)', async () => {
    dbSelectChain.rows = [makeUserRow({ deletedAt: new Date('2026-05-14T00:00:00.000Z') })];

    const result = await softDeleteUserAction(
      null,
      fd({ userId: '42', requestSource: 'gdpr_erasure', requestReference: VALID_REQUEST_REFERENCE })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('InvalidUserDeleteTransitionError');
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('rejects when user is missing', async () => {
    dbSelectChain.rows = [];
    const result = await softDeleteUserAction(
      null,
      fd({
        userId: '999',
        requestSource: 'gdpr_erasure',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('UserNotFoundError');
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('rejects invalid requestSource (empty / bogus / other)', async () => {
    dbSelectChain.rows = [makeUserRow({ deletedAt: null })];
    for (const bad of ['', 'other', 'security_incident', 'tos_violation']) {
      const result = await softDeleteUserAction(
        null,
        fd({ userId: '42', requestSource: bad, requestReference: VALID_REQUEST_REFERENCE })
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.name).toBe('InvalidErasureRequestSourceError');
    }
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('SELF-PROTECTION: rejects when actor tries to soft-delete their own account', async () => {
    // Note: the row is never loaded because the self-protect check is BEFORE
    // the DB round-trip. dbSelectChain.rows stays empty.
    dbSelectChain.rows = [];

    const result = await softDeleteUserAction(
      null,
      fd({
        userId: String(founder.id), // actor's own id
        requestSource: 'ops_cleanup',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('SelfDeleteForbiddenError');
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('FOUNDER-PROTECTION: rejects when target is another founder', async () => {
    dbSelectChain.rows = [
      makeUserRow({ id: 99, role: 'founder', email: 'other-founder@example.com', deletedAt: null }),
    ];

    const result = await softDeleteUserAction(
      null,
      fd({
        userId: '99', // not the actor's id (passes self-protect), but role=founder
        requestSource: 'internal_offboarding',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('FounderDeleteForbiddenError');
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// unsoftDeleteUserAction
// ---------------------------------------------------------------------------

describe('unsoftDeleteUserAction', () => {
  it('happy path: now() → null', async () => {
    dbSelectChain.rows = [makeUserRow({ deletedAt: new Date('2026-05-14T00:00:00.000Z') })];

    const result = await unsoftDeleteUserAction(
      null,
      fd({
        userId: '42',
        requestSource: 'ops_cleanup',
        requestReference: 'user emailed support 2026-05-15 to restore access',
      })
    );

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'soft_delete_transition') return;
    expect(result.transitionKind).toBe('un_soft_delete');
    expect(result.fromDeletedAt).toBe('2026-05-14T00:00:00.000Z');
    expect(result.toDeletedAt).toBeNull();
    expect(result.requestSource).toBe('ops_cleanup');
    expect(mockedAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'admin.user.un_soft_deleted' })
    );
    expect(mockedAddBreadcrumb).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' }));
  });

  it('rejects when user is currently active (deletedAt IS NULL)', async () => {
    dbSelectChain.rows = [makeUserRow({ deletedAt: null })];
    const result = await unsoftDeleteUserAction(
      null,
      fd({ userId: '42', requestSource: 'ops_cleanup', requestReference: VALID_REQUEST_REFERENCE })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('InvalidUserDeleteTransitionError');
  });

  it('rejects when user is missing', async () => {
    dbSelectChain.rows = [];
    const result = await unsoftDeleteUserAction(
      null,
      fd({ userId: '999', requestSource: 'ops_cleanup', requestReference: VALID_REQUEST_REFERENCE })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('UserNotFoundError');
  });

  it('rejects invalid requestSource (must be one of the 5 enum values)', async () => {
    dbSelectChain.rows = [makeUserRow({ deletedAt: new Date('2026-05-14T00:00:00.000Z') })];
    const result = await unsoftDeleteUserAction(
      null,
      fd({
        userId: '42',
        requestSource: 'whatever',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('InvalidErasureRequestSourceError');
  });

  it('SELF-PROTECTION: rejects when actor tries to un-soft-delete their own account', async () => {
    dbSelectChain.rows = [];

    const result = await unsoftDeleteUserAction(
      null,
      fd({
        userId: String(founder.id),
        requestSource: 'ops_cleanup',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('SelfDeleteForbiddenError');
  });

  it('FOUNDER-PROTECTION: rejects when target is another founder (even when soft-deleted)', async () => {
    dbSelectChain.rows = [
      makeUserRow({
        id: 99,
        role: 'founder',
        email: 'other-founder@example.com',
        deletedAt: new Date('2026-05-14T00:00:00.000Z'),
      }),
    ];

    const result = await unsoftDeleteUserAction(
      null,
      fd({
        userId: '99',
        requestSource: 'ops_cleanup',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('FounderDeleteForbiddenError');
  });
});

// ---------------------------------------------------------------------------
// requestReference validation (server-side defense vs client-side)
// ---------------------------------------------------------------------------

describe('requestReference validation', () => {
  it('rejects empty / whitespace-only / 3-char requestReference (>=4 chars trimmed required)', async () => {
    dbSelectChain.rows = [makeUserRow({ deletedAt: null })];

    for (const bad of ['', '   ', 'abc', '  ab  ']) {
      const result = await softDeleteUserAction(
        null,
        fd({ userId: '42', requestSource: 'gdpr_erasure', requestReference: bad })
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.name).toBe('MissingRequestReferenceError');
    }
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('accepts exactly 4 trimmed chars (boundary)', async () => {
    dbSelectChain.rows = [makeUserRow({ deletedAt: null })];

    const result = await softDeleteUserAction(
      null,
      fd({ userId: '42', requestSource: 'gdpr_erasure', requestReference: '  GDPR  ' })
    );

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'soft_delete_transition') return;
    expect(mockedAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ requestReference: 'GDPR' }),
      })
    );
  });
});

// ---------------------------------------------------------------------------
// userId validation
// ---------------------------------------------------------------------------

describe('userId validation', () => {
  it('rejects zero / non-numeric / negative ids', async () => {
    for (const bad of ['0', 'abc', '-5']) {
      const result = await softDeleteUserAction(
        null,
        fd({
          userId: bad,
          requestSource: 'gdpr_erasure',
          requestReference: VALID_REQUEST_REFERENCE,
        })
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.name).toBe('InvalidUserIdError');
    }
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Audit log defense-in-depth — INCLUDES userEmail (S88 legal/compliance
// EXTENSION extended to GDPR/CCPA semantics); EXCLUDES name + role + image +
// emailVerified + createdAt.
// ---------------------------------------------------------------------------

describe('audit log defense-in-depth (S89 GDPR/CCPA asymmetry)', () => {
  it('INCLUDES userEmail (auditor-required) AND EXCLUDES name / image / emailVerified / createdAt', async () => {
    dbSelectChain.rows = [
      makeUserRow({
        deletedAt: null,
        email: 'subject-for-audit@example.com',
        name: 'Target User PII Name DO NOT LEAK',
        image: 'https://leak-this-NOT.example.com/avatar-PII.png',
      }),
    ];

    await softDeleteUserAction(
      null,
      fd({
        userId: '42',
        requestSource: 'gdpr_erasure',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );

    const firstCall = mockedAuditLog.mock.calls[0];
    expect(firstCall).toBeDefined();
    const auditCall = firstCall![0] as { payload: Record<string, unknown> };
    const serialized = JSON.stringify(auditCall.payload);

    // INCLUSION: the erasure subject's identifier MUST be in the trail.
    expect(serialized).toContain('subject-for-audit@example.com');
    expect(auditCall.payload.userEmail).toBe('subject-for-audit@example.com');

    // EXCLUSION: orthogonal account state MUST NOT leak.
    expect(serialized).not.toContain('Target User PII Name DO NOT LEAK');
    expect(serialized).not.toContain('leak-this-NOT');
    expect(serialized).not.toContain('"name"');
    expect(serialized).not.toContain('"role"');
    expect(serialized).not.toContain('"image"');
    expect(serialized).not.toContain('"emailVerified"');
    expect(serialized).not.toContain('"createdAt"');
    expect(serialized).not.toContain('password');
    expect(serialized).not.toContain('token');
  });
});

// ---------------------------------------------------------------------------
// Founder gate
// ---------------------------------------------------------------------------

describe('founder gate', () => {
  it('returns error when requireFounder throws (notFound for non-admin)', async () => {
    mockedRequireFounder.mockRejectedValueOnce(new Error('NEXT_NOT_FOUND'));
    const result = await unsoftDeleteUserAction(
      null,
      fd({ userId: '42', requestSource: 'ops_cleanup', requestReference: VALID_REQUEST_REFERENCE })
    );
    expect(result.ok).toBe(false);
    expect(mockedAuditLog).not.toHaveBeenCalled();
    expect(mockedCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ tags: { area: 'admin.user.un_soft_delete' } })
    );
  });
});

// ---------------------------------------------------------------------------
// Error class smoke
// ---------------------------------------------------------------------------

describe('exported error classes', () => {
  it('UserNotFoundError carries userId', () => {
    const e = new UserNotFoundError(42);
    expect(e.userId).toBe(42);
    expect(e.name).toBe('UserNotFoundError');
  });
  it('InvalidUserIdError carries rawValue', () => {
    expect(new InvalidUserIdError('xyz').rawValue).toBe('xyz');
  });
  it('InvalidUserDeleteTransitionError carries attempted + fromDeletedAt', () => {
    const d = new Date('2026-05-14T00:00:00.000Z');
    const e = new InvalidUserDeleteTransitionError('soft_delete', d);
    expect(e.attemptedKind).toBe('soft_delete');
    expect(e.fromDeletedAt).toBe(d);
  });
  it('InvalidErasureRequestSourceError carries rawValue', () => {
    const e = new InvalidErasureRequestSourceError('security_incident');
    expect(e.rawValue).toBe('security_incident');
  });
  it('MissingRequestReferenceError has the canonical name', () => {
    const e = new MissingRequestReferenceError();
    expect(e.name).toBe('MissingRequestReferenceError');
  });
  it('UserUpdateFailedError carries kind + underlying cause', () => {
    const e = new UserUpdateFailedError('un_soft_delete', 'db boom');
    expect(e.attemptedKind).toBe('un_soft_delete');
    expect(e.underlying).toBe('db boom');
  });
  it('SelfDeleteForbiddenError carries actorId', () => {
    const e = new SelfDeleteForbiddenError(1);
    expect(e.actorId).toBe(1);
    expect(e.name).toBe('SelfDeleteForbiddenError');
  });
  it('FounderDeleteForbiddenError carries targetUserId', () => {
    const e = new FounderDeleteForbiddenError(99);
    expect(e.targetUserId).toBe(99);
    expect(e.name).toBe('FounderDeleteForbiddenError');
  });
  it('UserNotSoftDeletedError carries userId', () => {
    const e = new UserNotSoftDeletedError(42);
    expect(e.userId).toBe(42);
    expect(e.name).toBe('UserNotSoftDeletedError');
  });
});

// ===========================================================================
// S91 — gdprEraseUserWithCascadeAction (THIRD admin-triggered orchestrator
// class clone over the canonical S90 close-cascade pattern; regulated-data
// cascade variant for GDPR Article 17 / CCPA §1798.105 erasure requests).
// ===========================================================================

const originalRedisUrlS91 = process.env.REDIS_URL;

describe('gdprEraseUserWithCascadeAction (S91)', () => {
  beforeEach(() => {
    sharedMocks.enqueueGdprEraseUser.mockReset();
    if (originalRedisUrlS91 === undefined) {
      delete process.env.REDIS_URL;
    } else {
      process.env.REDIS_URL = originalRedisUrlS91;
    }
  });

  it('happy path (worker healthy + user already soft-deleted): enqueues + writes started + enqueued audits', async () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    sharedMocks.enqueueGdprEraseUser.mockResolvedValueOnce('gdpr-erasure:42:1747200000000');
    dbSelectChain.rows = [
      makeUserRow({
        id: 42,
        email: 'subject@example.com',
        deletedAt: new Date('2026-05-14T00:00:00.000Z'),
      }),
    ];

    const result = await gdprEraseUserWithCascadeAction(
      null,
      fd({
        userId: '42',
        requestSource: 'gdpr_erasure',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'gdpr_erase_with_cascade') return;
    expect(result.userId).toBe(42);
    expect(result.confirmedSubjectEmail).toBe('subject@example.com');
    expect(result.requestSource).toBe('gdpr_erasure');
    expect(result.cascadeEnqueued).toBe(true);
    expect(result.cascadeJobId).toBeTruthy();
    expect(result.idempotencyKey).toMatch(/^gdpr-erasure:42:\d+$/);

    // BullMQ enqueue carries confirmedSubjectEmail + requestSource (passed-
    // through-payload pattern element 3 — recipient captured BEFORE redaction)
    expect(sharedMocks.enqueueGdprEraseUser).toHaveBeenCalledTimes(1);
    const enqueueCall = sharedMocks.enqueueGdprEraseUser.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(enqueueCall.userId).toBe(42);
    expect(enqueueCall.confirmedSubjectEmail).toBe('subject@example.com');
    expect(enqueueCall.requestSource).toBe('gdpr_erasure');
    expect(enqueueCall.requestReference).toBe(VALID_REQUEST_REFERENCE);

    const auditActionTypes = mockedAuditLog.mock.calls.map(
      (c) => (c[0] as { actionType: string }).actionType
    );
    expect(auditActionTypes).toContain('admin.user.gdpr_erase_with_cascade.started');
    expect(auditActionTypes).toContain('orchestrator.gdpr_erasure.enqueued');

    expect(mockedAddBreadcrumb).toHaveBeenCalledWith(expect.objectContaining({ level: 'warning' }));

    expect(mockedRevalidate).toHaveBeenCalledWith('/admin/users');
    expect(mockedRevalidate).toHaveBeenCalledWith('/admin/users/42');
  });

  it('rejects when user has NOT been soft-deleted yet (pre-condition violation)', async () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    dbSelectChain.rows = [makeUserRow({ id: 42, deletedAt: null })];

    const result = await gdprEraseUserWithCascadeAction(
      null,
      fd({
        userId: '42',
        requestSource: 'gdpr_erasure',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('UserNotSoftDeletedError');
    expect(mockedAuditLog).not.toHaveBeenCalled();
    expect(sharedMocks.enqueueGdprEraseUser).not.toHaveBeenCalled();
  });

  it('worker-dormant fallback (REDIS_URL unset): still writes synchronous .started audit', async () => {
    delete process.env.REDIS_URL;
    dbSelectChain.rows = [makeUserRow({ id: 42, deletedAt: new Date('2026-05-14T00:00:00.000Z') })];

    const result = await gdprEraseUserWithCascadeAction(
      null,
      fd({
        userId: '42',
        requestSource: 'gdpr_erasure',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'gdpr_erase_with_cascade') return;
    expect(result.cascadeEnqueued).toBe(false);
    expect(result.cascadeJobId).toBeNull();
    expect(sharedMocks.enqueueGdprEraseUser).not.toHaveBeenCalled();

    const auditActionTypes = mockedAuditLog.mock.calls.map(
      (c) => (c[0] as { actionType: string }).actionType
    );
    expect(auditActionTypes).toContain('admin.user.gdpr_erase_with_cascade.started');
    expect(auditActionTypes).not.toContain('orchestrator.gdpr_erasure.enqueued');
  });

  it('BullMQ-throws fallback: catches the enqueue exception and returns enqueued=false', async () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    sharedMocks.enqueueGdprEraseUser.mockRejectedValueOnce(new Error('redis blip'));
    dbSelectChain.rows = [makeUserRow({ id: 42, deletedAt: new Date('2026-05-14T00:00:00.000Z') })];

    const result = await gdprEraseUserWithCascadeAction(
      null,
      fd({
        userId: '42',
        requestSource: 'gdpr_erasure',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'gdpr_erase_with_cascade') return;
    expect(result.cascadeEnqueued).toBe(false);
    expect(result.cascadeJobId).toBeNull();
    expect(result.message).toContain('BullMQ enqueue failed');
  });

  it('inherits self-protection: actor cannot GDPR-erase their own account', async () => {
    const result = await gdprEraseUserWithCascadeAction(
      null,
      fd({
        userId: String(founder.id),
        requestSource: 'gdpr_erasure',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('SelfDeleteForbiddenError');
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('inherits founder-protection: admin cannot GDPR-erase another founder', async () => {
    dbSelectChain.rows = [
      makeUserRow({
        id: 99,
        role: 'founder',
        deletedAt: new Date('2026-05-14T00:00:00.000Z'),
      }),
    ];
    const result = await gdprEraseUserWithCascadeAction(
      null,
      fd({
        userId: '99',
        requestSource: 'gdpr_erasure',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('FounderDeleteForbiddenError');
  });

  it('inherits requestSource enum + requestReference >=4-char validation', async () => {
    dbSelectChain.rows = [makeUserRow({ id: 42, deletedAt: new Date('2026-05-14T00:00:00.000Z') })];
    const badSource = await gdprEraseUserWithCascadeAction(
      null,
      fd({ userId: '42', requestSource: 'other', requestReference: VALID_REQUEST_REFERENCE })
    );
    expect(badSource.ok).toBe(false);
    if (badSource.ok) return;
    expect(badSource.name).toBe('InvalidErasureRequestSourceError');

    const badRef = await gdprEraseUserWithCascadeAction(
      null,
      fd({ userId: '42', requestSource: 'gdpr_erasure', requestReference: 'ab' })
    );
    expect(badRef.ok).toBe(false);
    if (badRef.ok) return;
    expect(badRef.name).toBe('MissingRequestReferenceError');
  });

  it('audit defense-in-depth: started payload INCLUDES confirmedSubjectEmail + EXCLUDES name/role/image', async () => {
    process.env.REDIS_URL = 'redis://localhost:6379';
    sharedMocks.enqueueGdprEraseUser.mockResolvedValueOnce('gdpr-erasure:42:0');
    dbSelectChain.rows = [
      makeUserRow({
        id: 42,
        email: 'subject-for-audit@example.com',
        name: 'Target User PII Name DO NOT LEAK',
        image: 'https://leak-this-NOT.example.com/avatar.png',
        deletedAt: new Date('2026-05-14T00:00:00.000Z'),
      }),
    ];

    await gdprEraseUserWithCascadeAction(
      null,
      fd({
        userId: '42',
        requestSource: 'gdpr_erasure',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );

    for (const call of mockedAuditLog.mock.calls) {
      const auditCall = call[0] as { payload: Record<string, unknown> };
      const serialized = JSON.stringify(auditCall.payload);
      expect(serialized).not.toContain('Target User PII Name DO NOT LEAK');
      expect(serialized).not.toContain('leak-this-NOT');
      expect(serialized).not.toContain('"image"');
      expect(serialized).not.toContain('"role"');
    }
    const startedCall = mockedAuditLog.mock.calls.find(
      (c) =>
        (c[0] as { actionType: string }).actionType === 'admin.user.gdpr_erase_with_cascade.started'
    );
    expect(startedCall).toBeDefined();
    expect(
      (startedCall![0] as { payload: Record<string, unknown> }).payload.confirmedSubjectEmail
    ).toBe('subject-for-audit@example.com');
  });

  it('founder gate: propagates requireFounder rejection through Sentry capture', async () => {
    mockedRequireFounder.mockRejectedValueOnce(new Error('NEXT_NOT_FOUND'));
    const result = await gdprEraseUserWithCascadeAction(
      null,
      fd({
        userId: '42',
        requestSource: 'gdpr_erasure',
        requestReference: VALID_REQUEST_REFERENCE,
      })
    );
    expect(result.ok).toBe(false);
    expect(mockedCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { area: 'admin.user.gdpr_erase_with_cascade' },
      })
    );
  });
});

// ---------------------------------------------------------------------------
// S93 — forceReauthAction (SECOND data point for the S89 [US] sub-class;
// OAuth-substrate analog to the conventional password-reset; carry-52
// closure).
// ---------------------------------------------------------------------------

const VALID_REAUTH_REFERENCE = 'user reported phone stolen 2026-05-15 via support@example.com';

describe('forceReauthAction', () => {
  it('happy path: stamps session_version_bumped_at, writes audit row with security forensic trail, breadcrumb at warning, revalidates both paths', async () => {
    dbSelectChain.rows = [
      makeUserRow({
        deletedAt: null,
        sessionVersionBumpedAt: null as Date | null,
      }),
    ];

    const result = await forceReauthAction(
      null,
      fd({
        userId: '42',
        requestSource: 'security_incident',
        requestReference: VALID_REAUTH_REFERENCE,
      })
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('force_reauth');
    if (result.kind !== 'force_reauth') return;
    expect(result.userId).toBe(42);
    expect(result.userEmail).toBe('target@example.com');
    expect(result.previousBumpedAt).toBeNull();
    expect(result.newBumpedAt).not.toBeNull();
    expect(result.requestSource).toBe('security_incident');

    expect(mockedAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'admin.user.force_reauth.initiated',
        actorUserId: founder.id,
        targetType: 'user',
        targetId: 42,
        payload: expect.objectContaining({
          transitionKind: 'force_reauth',
          userId: 42,
          userEmail: 'target@example.com',
          previousBumpedAt: null,
          requestSource: 'security_incident',
          requestReference: VALID_REAUTH_REFERENCE,
          requestedByUserId: founder.id,
        }),
      })
    );

    expect(mockedAddBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'admin.user',
        level: 'warning',
      })
    );

    expect(mockedRevalidate).toHaveBeenCalledWith('/admin/users');
    expect(mockedRevalidate).toHaveBeenCalledWith('/admin/users/42');
  });

  it('captures previousBumpedAt when a prior force-reauth event exists', async () => {
    const prior = new Date('2026-05-10T00:00:00.000Z');
    dbSelectChain.rows = [makeUserRow({ deletedAt: null, sessionVersionBumpedAt: prior })];

    const result = await forceReauthAction(
      null,
      fd({
        userId: '42',
        requestSource: 'suspected_compromise',
        requestReference: VALID_REAUTH_REFERENCE,
      })
    );

    expect(result.ok).toBe(true);
    if (!result.ok || result.kind !== 'force_reauth') return;
    expect(result.previousBumpedAt).toBe(prior.toISOString());
  });

  it('rejects when target user is currently soft-deleted (pre-condition)', async () => {
    dbSelectChain.rows = [
      makeUserRow({
        deletedAt: new Date('2026-05-14T00:00:00.000Z'),
        sessionVersionBumpedAt: null as Date | null,
      }),
    ];

    const result = await forceReauthAction(
      null,
      fd({
        userId: '42',
        requestSource: 'ops_request',
        requestReference: VALID_REAUTH_REFERENCE,
      })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('UserSoftDeletedForReauthError');
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('rejects when user is missing', async () => {
    dbSelectChain.rows = [];
    const result = await forceReauthAction(
      null,
      fd({
        userId: '999',
        requestSource: 'security_incident',
        requestReference: VALID_REAUTH_REFERENCE,
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('UserNotFoundError');
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('rejects invalid requestSource: empty / bogus / S89 ERASURE_REQUEST_SOURCES value (cross-enum guard)', async () => {
    dbSelectChain.rows = [makeUserRow({ deletedAt: null, sessionVersionBumpedAt: null })];
    // 'gdpr_erasure' is a valid S89 erasure source but NOT a valid S93 reauth
    // source — defends against accidental cross-enum reuse.
    for (const bad of ['', 'other', 'gdpr_erasure', 'password_reset']) {
      const result = await forceReauthAction(
        null,
        fd({
          userId: '42',
          requestSource: bad,
          requestReference: VALID_REAUTH_REFERENCE,
        })
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.name).toBe('InvalidReauthRequestSourceError');
    }
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('rejects missing / whitespace / too-short requestReference', async () => {
    dbSelectChain.rows = [makeUserRow({ deletedAt: null, sessionVersionBumpedAt: null })];
    for (const bad of ['', '   ', 'abc', '   x  ']) {
      const result = await forceReauthAction(
        null,
        fd({
          userId: '42',
          requestSource: 'security_incident',
          requestReference: bad,
        })
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.name).toBe('MissingRequestReferenceError');
    }
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('SELF-PROTECTION: rejects when actor tries to force-reauth their own account (BEFORE DB load)', async () => {
    dbSelectChain.rows = []; // row never loaded

    const result = await forceReauthAction(
      null,
      fd({
        userId: String(founder.id),
        requestSource: 'security_incident',
        requestReference: VALID_REAUTH_REFERENCE,
      })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('SelfDeleteForbiddenError');
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('FOUNDER-PROTECTION: rejects when target is another founder', async () => {
    dbSelectChain.rows = [
      makeUserRow({
        id: 99,
        role: 'founder',
        email: 'other-founder@example.com',
        deletedAt: null,
        sessionVersionBumpedAt: null,
      }),
    ];

    const result = await forceReauthAction(
      null,
      fd({
        userId: '99',
        requestSource: 'security_incident',
        requestReference: VALID_REAUTH_REFERENCE,
      })
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe('FounderDeleteForbiddenError');
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('rejects invalid userId (zero / negative / non-numeric)', async () => {
    for (const bad of ['0', '-1', 'not-a-number']) {
      const result = await forceReauthAction(
        null,
        fd({
          userId: bad,
          requestSource: 'security_incident',
          requestReference: VALID_REAUTH_REFERENCE,
        })
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.name).toBe('InvalidUserIdError');
    }
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('audit-log defense-in-depth: INCLUDES userEmail; EXCLUDES name / role / image / emailVerified / googleSsoId / createdAt', async () => {
    dbSelectChain.rows = [
      makeUserRow({
        id: 42,
        email: 'subject-for-audit@example.com',
        name: 'Target User PII Name DO NOT LEAK',
        image: 'https://leak-this-NOT.example.com/avatar-PII.png',
        googleSsoId: 'leak-this-NOT-google-sub',
        deletedAt: null,
        sessionVersionBumpedAt: null,
      }),
    ];

    await forceReauthAction(
      null,
      fd({
        userId: '42',
        requestSource: 'security_incident',
        requestReference: VALID_REAUTH_REFERENCE,
      })
    );

    expect(mockedAuditLog).toHaveBeenCalledTimes(1);
    const auditCall = mockedAuditLog.mock.calls[0]![0] as {
      payload: Record<string, unknown>;
    };
    expect(auditCall.payload.userEmail).toBe('subject-for-audit@example.com');
    const serialized = JSON.stringify(auditCall.payload);
    expect(serialized).not.toContain('Target User PII Name DO NOT LEAK');
    expect(serialized).not.toContain('leak-this-NOT');
    expect(serialized).not.toContain('"image"');
    expect(serialized).not.toContain('"role"');
    expect(serialized).not.toContain('"googleSsoId"');
    expect(serialized).not.toContain('"createdAt"');
  });

  it('founder gate: propagates requireFounder rejection through Sentry capture', async () => {
    mockedRequireFounder.mockRejectedValueOnce(new Error('NEXT_NOT_FOUND'));
    const result = await forceReauthAction(
      null,
      fd({
        userId: '42',
        requestSource: 'security_incident',
        requestReference: VALID_REAUTH_REFERENCE,
      })
    );
    expect(result.ok).toBe(false);
    expect(mockedCaptureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { area: 'admin.user.force_reauth' },
      })
    );
  });
});

// ---------------------------------------------------------------------------
// S93 — typed error smoke (instantiation + name + message shape)
// ---------------------------------------------------------------------------

describe('S93 force-reauth typed errors', () => {
  it('UserSoftDeletedForReauthError carries userId + canonical name', () => {
    const e = new UserSoftDeletedForReauthError(123);
    expect(e.name).toBe('UserSoftDeletedForReauthError');
    expect(e.userId).toBe(123);
    expect(e.message).toMatch(/cannot force-reauth user 123/);
  });

  it('InvalidReauthRequestSourceError carries rawValue', () => {
    const e = new InvalidReauthRequestSourceError('bogus_value');
    expect(e.name).toBe('InvalidReauthRequestSourceError');
    expect(e.rawValue).toBe('bogus_value');
    expect(e.message).toContain('requestSource must be one of');
  });

  it('ForceReauthUpdateFailedError carries userId + optional underlying', () => {
    const e = new ForceReauthUpdateFailedError(42, 'ETIMEDOUT');
    expect(e.name).toBe('ForceReauthUpdateFailedError');
    expect(e.userId).toBe(42);
    expect(e.underlying).toBe('ETIMEDOUT');
    expect(e.message).toContain('ETIMEDOUT');
  });
});
