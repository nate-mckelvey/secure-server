/**
 * apps/web/app/admin/users/admin-force-disable-2fa.actions.test.ts
 *
 * S100 — coverage for adminForceDisable2faAction (carry-93 closure). THIRD
 * data point in the S89 [US] user-scoped mutation sub-class (after S89
 * soft-delete + S93 force-reauth) — triggers the rule-of-three precursor.
 *
 * Axes covered:
 *   - Happy path (target enrolled in 2FA + not soft-deleted + non-founder
 *     + actor != target + type-to-confirm matches) → 4-step disable runs;
 *     audit .started + .completed rows; Sentry warning breadcrumb;
 *     revalidate.
 *   - SELF-PROTECTION: actor.id === userId → SelfDeleteForbiddenError
 *     (server-side defense vs crafted POST).
 *   - FOUNDER-PROTECTION: target.role==='founder' && target.id !== actor.id
 *     → FounderDeleteForbiddenError.
 *   - Pre-condition: target soft-deleted → UserSoftDeletedFor2faDisableError.
 *   - Pre-condition: target NOT enrolled (twoFactorEnabledAt IS NULL) →
 *     UserNotEnrolledIn2faError.
 *   - Type-to-confirm: typeConfirm !== userEmail →
 *     AdminForceDisable2faTypeConfirmMismatchError.
 *   - Invalid request_source enum → InvalidAdminForceDisable2faRequestSourceError.
 *   - Missing request_reference → MissingRequestReferenceError.
 *   - User-not-found → UserNotFoundError.
 *   - Audit payload defense-in-depth: INCLUDES userEmail +
 *     previousTwoFactorEnabledAt + deletedRecoveryCodes + requestSource +
 *     requestReference; EXCLUDES name + role + image + emailVerified +
 *     googleSsoId + createdAt + 2FA secret material.
 */

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('@/lib/auth-helpers', () => ({
  requireFounder: vi.fn(),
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
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    adminScopedQuery: <T>(_reason: unknown, fn: () => Promise<T> | T) => Promise.resolve(fn()),
  };
});

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

const dbSelectChain = { rows: [] as Array<Record<string, unknown>> };
const dbUpdateCalls = { calls: [] as Array<Record<string, unknown>> };
const dbHelperMocks = vi.hoisted(() => ({
  disableActiveUser2faSecretByUserId: vi.fn(),
  deleteUnusedRecoveryCodesByUserId: vi.fn(),
  deleteAllWebauthnCredentialsByUserId: vi.fn(),
  deleteAllTrustedDevicesByUserId: vi.fn(),
  deleteAllPushSubscriptionsByUserId: vi.fn(),
  deleteAllEmailOtpCodesByUserId: vi.fn(),
}));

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
      set: (vals: Record<string, unknown>) => ({
        where: () => {
          dbUpdateCalls.calls.push(vals);
          return Promise.resolve(undefined);
        },
      }),
    })),
  },
  users: {
    id: {},
    email: {},
    role: {},
    deletedAt: {},
    twoFactorEnabledAt: {},
    sessionVersionBumpedAt: {},
    updatedAt: {},
  },
  eq: vi.fn(),
  disableActiveUser2faSecretByUserId: (opts: unknown) =>
    dbHelperMocks.disableActiveUser2faSecretByUserId(opts),
  deleteUnusedRecoveryCodesByUserId: (userId: number) =>
    dbHelperMocks.deleteUnusedRecoveryCodesByUserId(userId),
  deleteAllWebauthnCredentialsByUserId: (userId: number) =>
    dbHelperMocks.deleteAllWebauthnCredentialsByUserId(userId),
  deleteAllTrustedDevicesByUserId: (userId: number) =>
    dbHelperMocks.deleteAllTrustedDevicesByUserId(userId),
  deleteAllPushSubscriptionsByUserId: (userId: number) =>
    dbHelperMocks.deleteAllPushSubscriptionsByUserId(userId),
  deleteAllEmailOtpCodesByUserId: (userId: number) =>
    dbHelperMocks.deleteAllEmailOtpCodesByUserId(userId),
}));

import { adminForceDisable2faAction } from './actions';
import {
  UserNotFoundError,
  UserNotEnrolledIn2faError,
  UserSoftDeletedFor2faDisableError,
  SelfDeleteForbiddenError,
  FounderDeleteForbiddenError,
  AdminForceDisable2faTypeConfirmMismatchError,
  InvalidAdminForceDisable2faRequestSourceError,
  MissingRequestReferenceError,
} from './_lib/action-types';

import { requireFounder } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

const mockedRequireFounder = requireFounder as unknown as Mock;
const mockedAuditLog = auditLog as unknown as Mock;
const mockedRevalidate = revalidatePath as unknown as Mock;
const mockedAddBreadcrumb = (Sentry as unknown as { addBreadcrumb: Mock }).addBreadcrumb;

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

const TWO_FACTOR_ENABLED_AT = new Date('2026-04-01T12:00:00.000Z');

function makeUserRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 42,
    email: 'target@example.com',
    name: 'Target User PII Name DO NOT LEAK',
    role: 'client_user' as const,
    googleSsoId: 'goog-secret-DO-NOT-LEAK',
    image: 'https://leak-NOT.example.com/PII.png',
    emailVerified: new Date('2026-01-01T00:00:00.000Z'),
    deletedAt: null as Date | null,
    twoFactorEnabledAt: TWO_FACTOR_ENABLED_AT as Date | null,
    sessionVersionBumpedAt: null as Date | null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

const VALID_REFERENCE = 'user emailed support 2026-05-17 — phone stolen, codes lost';

beforeEach(() => {
  vi.clearAllMocks();
  dbSelectChain.rows = [];
  dbUpdateCalls.calls = [];
  mockedRequireFounder.mockResolvedValue(founder);
  dbHelperMocks.disableActiveUser2faSecretByUserId.mockResolvedValue({
    ok: true,
    disabledRows: 1,
  });
  dbHelperMocks.deleteUnusedRecoveryCodesByUserId.mockResolvedValue({
    ok: true,
    deletedRows: 7,
  });
  // S102 — default: user has no webauthn credentials enrolled.
  dbHelperMocks.deleteAllWebauthnCredentialsByUserId.mockResolvedValue({
    ok: true,
    deletedRows: 0,
  });
  // S103 — default: user has no trusted-device rows.
  dbHelperMocks.deleteAllTrustedDevicesByUserId.mockResolvedValue({
    ok: true,
    deletedRows: 0,
  });
  // S113 — default: user has no email-OTP rows.
  dbHelperMocks.deleteAllEmailOtpCodesByUserId.mockResolvedValue({
    ok: true,
    deletedRows: 0,
  });
  // S105 — default: user has no push subscription rows.
  dbHelperMocks.deleteAllPushSubscriptionsByUserId.mockResolvedValue({
    ok: true,
    deletedRows: 0,
  });
});

describe('adminForceDisable2faAction — happy path', () => {
  it('runs the 4-step disable + writes .started + .completed audit rows + warning breadcrumb + revalidates', async () => {
    dbSelectChain.rows = [makeUserRow()];

    const result = await adminForceDisable2faAction(
      null,
      fd({
        userId: '42',
        requestSource: 'support_ticket',
        requestReference: VALID_REFERENCE,
        typeConfirm: 'target@example.com',
      })
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe('admin_force_disable_2fa');
    if (result.kind !== 'admin_force_disable_2fa') return;
    expect(result.userId).toBe(42);
    expect(result.userEmail).toBe('target@example.com');
    expect(result.deletedRecoveryCodes).toBe(7);
    expect(result.previousTwoFactorEnabledAt).toBe(TWO_FACTOR_ENABLED_AT.toISOString());
    expect(result.requestSource).toBe('support_ticket');

    // .started audit row
    expect(mockedAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'admin.user.force_disable_2fa.started',
        actorUserId: 1,
        targetType: 'user',
        targetId: 42,
        payload: expect.objectContaining({
          transitionKind: 'admin_force_disable_2fa',
          userId: 42,
          userEmail: 'target@example.com',
          previousTwoFactorEnabledAt: TWO_FACTOR_ENABLED_AT.toISOString(),
          requestSource: 'support_ticket',
          requestReference: VALID_REFERENCE,
        }),
      })
    );

    // .completed audit row
    expect(mockedAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'admin.user.force_disable_2fa.completed',
        payload: expect.objectContaining({
          deletedRecoveryCodes: 7,
          disabledSecretRows: 1,
        }),
      })
    );

    // helpers invoked
    expect(dbHelperMocks.disableActiveUser2faSecretByUserId).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 42 })
    );
    expect(dbHelperMocks.deleteUnusedRecoveryCodesByUserId).toHaveBeenCalledWith(42);

    // UPDATE on users flips twoFactorEnabledAt=null + bumps sessionVersionBumpedAt
    expect(dbUpdateCalls.calls.length).toBe(1);
    const updateVals = dbUpdateCalls.calls[0]!;
    expect(updateVals.twoFactorEnabledAt).toBeNull();
    expect(updateVals.sessionVersionBumpedAt).toBeInstanceOf(Date);

    expect(mockedAddBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'admin.user',
        level: 'warning',
      })
    );

    expect(mockedRevalidate).toHaveBeenCalledWith('/admin/users');
    expect(mockedRevalidate).toHaveBeenCalledWith('/admin/users/42');
  });

  it('audit payload defense-in-depth: INCLUDES userEmail + previousTwoFactorEnabledAt + requestSource + requestReference; EXCLUDES name / role / image / googleSsoId / emailVerified / createdAt', async () => {
    dbSelectChain.rows = [makeUserRow()];

    await adminForceDisable2faAction(
      null,
      fd({
        userId: '42',
        requestSource: 'lost_authenticator_lost_codes',
        requestReference: VALID_REFERENCE,
        typeConfirm: 'target@example.com',
      })
    );

    const completedCall = mockedAuditLog.mock.calls.find(
      (c) =>
        (c[0] as { actionType: string }).actionType === 'admin.user.force_disable_2fa.completed'
    );
    expect(completedCall).toBeDefined();
    const payload = (completedCall![0] as { payload: Record<string, unknown> }).payload;

    // INCLUDES
    expect(payload).toHaveProperty('userEmail', 'target@example.com');
    expect(payload).toHaveProperty('previousTwoFactorEnabledAt');
    expect(payload).toHaveProperty('requestSource', 'lost_authenticator_lost_codes');
    expect(payload).toHaveProperty('requestReference', VALID_REFERENCE);

    // EXCLUDES — assert keys are NOT present (catches accidental future leaks)
    expect(payload).not.toHaveProperty('name');
    expect(payload).not.toHaveProperty('role');
    expect(payload).not.toHaveProperty('image');
    expect(payload).not.toHaveProperty('googleSsoId');
    expect(payload).not.toHaveProperty('emailVerified');
    expect(payload).not.toHaveProperty('createdAt');

    // Smoke-test the serialized JSON for surprising PII keywords
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('DO NOT LEAK');
    expect(serialized).not.toContain('goog-secret');
    expect(serialized).not.toContain('leak-NOT');
  });
});

describe('adminForceDisable2faAction — guards', () => {
  it('self-protection: actor.id === userId → SelfDeleteForbiddenError (BEFORE DB load)', async () => {
    const result = await adminForceDisable2faAction(
      null,
      fd({
        userId: String(founder.id),
        requestSource: 'support_ticket',
        requestReference: VALID_REFERENCE,
        typeConfirm: 'whatever@example.com',
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe(new SelfDeleteForbiddenError(founder.id).name);
    expect(dbHelperMocks.disableActiveUser2faSecretByUserId).not.toHaveBeenCalled();
  });

  it('founder-protection: target is founder + different from actor → FounderDeleteForbiddenError', async () => {
    dbSelectChain.rows = [
      makeUserRow({ id: 99, role: 'founder', email: 'co-founder@example.com' }),
    ];

    const result = await adminForceDisable2faAction(
      null,
      fd({
        userId: '99',
        requestSource: 'support_ticket',
        requestReference: VALID_REFERENCE,
        typeConfirm: 'co-founder@example.com',
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe(new FounderDeleteForbiddenError(99).name);
    expect(dbHelperMocks.disableActiveUser2faSecretByUserId).not.toHaveBeenCalled();
  });

  it('pre-condition: target NOT enrolled (twoFactorEnabledAt IS NULL) → UserNotEnrolledIn2faError', async () => {
    dbSelectChain.rows = [makeUserRow({ twoFactorEnabledAt: null })];

    const result = await adminForceDisable2faAction(
      null,
      fd({
        userId: '42',
        requestSource: 'support_ticket',
        requestReference: VALID_REFERENCE,
        typeConfirm: 'target@example.com',
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe(new UserNotEnrolledIn2faError(42).name);
  });

  it('pre-condition: target soft-deleted → UserSoftDeletedFor2faDisableError', async () => {
    dbSelectChain.rows = [makeUserRow({ deletedAt: new Date('2026-04-01T00:00:00.000Z') })];

    const result = await adminForceDisable2faAction(
      null,
      fd({
        userId: '42',
        requestSource: 'support_ticket',
        requestReference: VALID_REFERENCE,
        typeConfirm: 'target@example.com',
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe(new UserSoftDeletedFor2faDisableError(42).name);
  });

  it('type-to-confirm: input mismatches subject email → AdminForceDisable2faTypeConfirmMismatchError', async () => {
    dbSelectChain.rows = [makeUserRow()];

    const result = await adminForceDisable2faAction(
      null,
      fd({
        userId: '42',
        requestSource: 'support_ticket',
        requestReference: VALID_REFERENCE,
        typeConfirm: 'wrong@example.com',
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe(new AdminForceDisable2faTypeConfirmMismatchError().name);
    expect(dbHelperMocks.disableActiveUser2faSecretByUserId).not.toHaveBeenCalled();
  });

  it('type-to-confirm: case-sensitive (Target@example.com != target@example.com)', async () => {
    dbSelectChain.rows = [makeUserRow()];

    const result = await adminForceDisable2faAction(
      null,
      fd({
        userId: '42',
        requestSource: 'support_ticket',
        requestReference: VALID_REFERENCE,
        typeConfirm: 'Target@example.com',
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe(new AdminForceDisable2faTypeConfirmMismatchError().name);
  });

  it('invalid request_source enum → InvalidAdminForceDisable2faRequestSourceError', async () => {
    dbSelectChain.rows = [makeUserRow()];

    const result = await adminForceDisable2faAction(
      null,
      fd({
        userId: '42',
        requestSource: 'gdpr_erasure', // S89 enum value — rejected by S100 enum
        requestReference: VALID_REFERENCE,
        typeConfirm: 'target@example.com',
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe(
      new InvalidAdminForceDisable2faRequestSourceError('gdpr_erasure').name
    );
  });

  it('rejects S98 self_service value at request_source (cross-enum REJECT runtime guard)', async () => {
    dbSelectChain.rows = [makeUserRow()];

    const result = await adminForceDisable2faAction(
      null,
      fd({
        userId: '42',
        requestSource: 'self_service',
        requestReference: VALID_REFERENCE,
        typeConfirm: 'target@example.com',
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe(
      new InvalidAdminForceDisable2faRequestSourceError('self_service').name
    );
  });

  it('missing request_reference (under 4 chars) → MissingRequestReferenceError', async () => {
    dbSelectChain.rows = [makeUserRow()];

    const result = await adminForceDisable2faAction(
      null,
      fd({
        userId: '42',
        requestSource: 'support_ticket',
        requestReference: '   x  ', // 1 char post-trim
        typeConfirm: 'target@example.com',
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe(new MissingRequestReferenceError().name);
  });

  it('user-not-found → UserNotFoundError', async () => {
    dbSelectChain.rows = [];

    const result = await adminForceDisable2faAction(
      null,
      fd({
        userId: '999',
        requestSource: 'support_ticket',
        requestReference: VALID_REFERENCE,
        typeConfirm: 'target@example.com',
      })
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.name).toBe(new UserNotFoundError(999).name);
  });
});
