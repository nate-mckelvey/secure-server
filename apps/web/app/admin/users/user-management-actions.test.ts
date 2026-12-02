/**
 * Unit tests for createUserAction + assignUserTypeAction
 * (user-management-actions.ts). Same isolation style as the sibling
 * actions.test.ts: db/auth/audit/logger/Sentry/revalidate all mocked.
 *
 * Coverage:
 *   - createUserAction happy path (role client_user, type validated active,
 *     email lowercased, audit + revalidate)
 *   - createUserAction with no type → userTypeId null
 *   - createUserAction duplicate email / invalid email / empty name
 *   - createUserAction inactive type → UnknownUserTypeError
 *   - assignUserTypeAction set + clear paths (audit from/to payload)
 *   - assignUserTypeAction missing user / inactive type
 *   - founder gate propagation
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
vi.mock('@client/shared', async () => {
  const actual = await vi.importActual<typeof ClientShared>('@client/shared');
  return {
    ...actual,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    adminScopedQuery: <T>(_opts: unknown, fn: () => Promise<T> | T) => Promise.resolve(fn()),
  };
});

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

const selectQueue: Array<Array<Record<string, unknown>>> = [];
const insertCalls: Array<Record<string, unknown>> = [];
const updateCalls: Array<Record<string, unknown>> = [];

vi.mock('@client/db', () => ({
  db: {
    select: vi.fn(() => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(selectQueue.shift() ?? []),
        }),
      }),
    })),
    insert: vi.fn(() => ({
      values: (v: Record<string, unknown>) => {
        insertCalls.push(v);
        return Promise.resolve();
      },
    })),
    update: vi.fn(() => ({
      set: (v: Record<string, unknown>) => ({
        where: () => {
          updateCalls.push(v);
          return Promise.resolve();
        },
      }),
    })),
  },
  users: { id: {}, email: {}, userTypeId: {}, role: {} },
  userTypes: { id: {}, typeKey: {}, active: {} },
  eq: vi.fn(),
  and: vi.fn(),
  ne: vi.fn(),
}));

import {
  createUserAction,
  assignUserTypeAction,
  setUserRoleAction,
} from './user-management-actions';
import {
  InvalidEmailError,
  DuplicateEmailError,
  InvalidNameError,
  InvalidRoleAssignmentError,
  TargetUserNotFoundError,
  UnknownUserTypeError,
} from './_lib/user-management-action-types';

import { requireFounder } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import { revalidatePath } from 'next/cache';

const mockedRequireFounder = requireFounder as unknown as Mock;
const mockedAuditLog = auditLog as unknown as Mock;
const mockedRevalidate = revalidatePath as unknown as Mock;

const FOUNDER = { id: 7, email: 'founder@example.com', role: 'founder' };

function fd(entries: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(entries)) f.set(k, v);
  return f;
}

beforeEach(() => {
  vi.clearAllMocks();
  selectQueue.length = 0;
  insertCalls.length = 0;
  updateCalls.length = 0;
  mockedRequireFounder.mockResolvedValue(FOUNDER);
});

// ---------------------------------------------------------------------------
// createUserAction
// ---------------------------------------------------------------------------

describe('createUserAction', () => {
  it('creates a client_user with an active type; email lowercased', async () => {
    selectQueue.push([{ id: 3, typeKey: 'accounting', active: true }]); // type load
    selectQueue.push([]); // email dup check
    selectQueue.push([{ id: 21 }]); // read-back
    const res = await createUserAction(
      fd({ email: 'Pat@Example.com', name: 'Pat Doe', userTypeId: '3' })
    );
    expect(res).toMatchObject({
      ok: true,
      kind: 'user_created',
      userId: 21,
      email: 'pat@example.com',
      userTypeId: 3,
    });
    expect(insertCalls[0]).toMatchObject({
      email: 'pat@example.com',
      name: 'Pat Doe',
      role: 'client_user',
      userTypeId: 3,
    });
    expect(mockedAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'admin.user.created', targetId: 21 })
    );
    expect(mockedRevalidate).toHaveBeenCalledWith('/admin/users');
  });

  it('no type selected → userTypeId null', async () => {
    selectQueue.push([]); // email dup check
    selectQueue.push([{ id: 22 }]); // read-back
    const res = await createUserAction(fd({ email: 'a@b.co', name: 'A', userTypeId: '' }));
    expect(res).toMatchObject({ ok: true, userTypeId: null });
    expect(insertCalls[0]).toMatchObject({ userTypeId: null });
  });

  it('duplicate email → DuplicateEmailError result, no insert', async () => {
    selectQueue.push([{ id: 9 }]); // email dup hit
    const res = await createUserAction(fd({ email: 'a@b.co', name: 'A' }));
    expect(res).toMatchObject({ ok: false, name: new DuplicateEmailError('a@b.co').name });
    expect(insertCalls).toHaveLength(0);
  });

  it('rejects garbage email and empty name', async () => {
    expect(await createUserAction(fd({ email: 'not-an-email', name: 'A' }))).toMatchObject({
      ok: false,
      name: new InvalidEmailError('x').name,
    });
    expect(await createUserAction(fd({ email: 'a@b.co', name: '  ' }))).toMatchObject({
      ok: false,
      name: new InvalidNameError('empty').name,
    });
    expect(insertCalls).toHaveLength(0);
  });

  it('inactive type → UnknownUserTypeError result', async () => {
    selectQueue.push([{ id: 3, typeKey: 'old', active: false }]);
    const res = await createUserAction(fd({ email: 'a@b.co', name: 'A', userTypeId: '3' }));
    expect(res).toMatchObject({ ok: false, name: new UnknownUserTypeError(3).name });
    expect(insertCalls).toHaveLength(0);
  });

  it('propagates the founder gate as an error result', async () => {
    mockedRequireFounder.mockRejectedValue(new Error('NEXT_NOT_FOUND'));
    const res = await createUserAction(fd({ email: 'a@b.co', name: 'A' }));
    expect(res.ok).toBe(false);
    expect(insertCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// assignUserTypeAction
// ---------------------------------------------------------------------------

describe('assignUserTypeAction', () => {
  it('assigns an active type; audit carries from/to + typeKey', async () => {
    selectQueue.push([{ id: 21, email: 'pat@example.com', userTypeId: null }]); // user load
    selectQueue.push([{ id: 3, typeKey: 'accounting', active: true }]); // type load
    const res = await assignUserTypeAction(fd({ userId: '21', userTypeId: '3' }));
    expect(res).toMatchObject({ ok: true, kind: 'type_assigned', userId: 21, userTypeId: 3 });
    expect(updateCalls[0]).toMatchObject({ userTypeId: 3 });
    const payload = mockedAuditLog.mock.calls[0]![0].payload;
    expect(payload).toMatchObject({ from: null, to: 3, typeKey: 'accounting' });
  });

  it('clears the type (empty select) without loading a type row', async () => {
    selectQueue.push([{ id: 21, email: 'pat@example.com', userTypeId: 3 }]); // user load only
    const res = await assignUserTypeAction(fd({ userId: '21', userTypeId: '' }));
    expect(res).toMatchObject({ ok: true, userTypeId: null });
    expect(updateCalls[0]).toMatchObject({ userTypeId: null });
    const payload = mockedAuditLog.mock.calls[0]![0].payload;
    expect(payload).toMatchObject({ from: 3, to: null, typeKey: null });
  });

  it('missing user → TargetUserNotFoundError result', async () => {
    selectQueue.push([]);
    const res = await assignUserTypeAction(fd({ userId: '99', userTypeId: '3' }));
    expect(res).toMatchObject({ ok: false, name: new TargetUserNotFoundError(99).name });
    expect(updateCalls).toHaveLength(0);
  });

  it('inactive type → UnknownUserTypeError result, no write', async () => {
    selectQueue.push([{ id: 21, email: 'pat@example.com', userTypeId: null }]);
    selectQueue.push([{ id: 3, typeKey: 'old', active: false }]);
    const res = await assignUserTypeAction(fd({ userId: '21', userTypeId: '3' }));
    expect(res).toMatchObject({ ok: false, name: new UnknownUserTypeError(3).name });
    expect(updateCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// setUserRoleAction
// ---------------------------------------------------------------------------

describe('setUserRoleAction', () => {
  it('promotes a client_user to operator; audit carries from/to', async () => {
    selectQueue.push([{ id: 21, email: 'pat@example.com', role: 'client_user' }]);
    const res = await setUserRoleAction(fd({ userId: '21', role: 'operator' }));
    expect(res).toMatchObject({ ok: true, kind: 'role_assigned', userId: 21, role: 'operator' });
    expect(updateCalls[0]).toMatchObject({ role: 'operator' });
    expect(mockedAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'admin.user.role_assigned',
        targetId: 21,
        payload: { from: 'client_user', to: 'operator' },
      })
    );
    expect(mockedRevalidate).toHaveBeenCalledWith('/admin/users');
    expect(mockedRevalidate).toHaveBeenCalledWith('/admin/users/21');
  });

  it('demotes an operator back to client_user', async () => {
    selectQueue.push([{ id: 21, email: 'pat@example.com', role: 'operator' }]);
    const res = await setUserRoleAction(fd({ userId: '21', role: 'client_user' }));
    expect(res).toMatchObject({ ok: true, kind: 'role_assigned', role: 'client_user' });
    expect(updateCalls[0]).toMatchObject({ role: 'client_user' });
  });

  it("rejects roles outside {operator, client_user} — 'founder' can never be granted", async () => {
    for (const role of ['founder', 'pm', 'garbage']) {
      const res = await setUserRoleAction(fd({ userId: '21', role }));
      expect(res).toMatchObject({
        ok: false,
        name: new InvalidRoleAssignmentError('unknown_role').name,
      });
    }
    expect(updateCalls).toHaveLength(0);
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });

  it('rejects changing a founder row', async () => {
    selectQueue.push([{ id: 9, email: 'other-founder@example.com', role: 'founder' }]);
    const res = await setUserRoleAction(fd({ userId: '9', role: 'operator' }));
    expect(res).toMatchObject({
      ok: false,
      name: new InvalidRoleAssignmentError('target_is_founder').name,
    });
    expect(updateCalls).toHaveLength(0);
  });

  it('rejects self-change before any DB read', async () => {
    const res = await setUserRoleAction(fd({ userId: '7', role: 'operator' }));
    expect(res).toMatchObject({
      ok: false,
      name: new InvalidRoleAssignmentError('self_change').name,
    });
    expect(updateCalls).toHaveLength(0);
  });

  it('missing user → TargetUserNotFoundError result', async () => {
    selectQueue.push([]);
    const res = await setUserRoleAction(fd({ userId: '99', role: 'operator' }));
    expect(res).toMatchObject({ ok: false, name: new TargetUserNotFoundError(99).name });
    expect(updateCalls).toHaveLength(0);
  });

  it('propagates the founder gate as an error result', async () => {
    mockedRequireFounder.mockRejectedValueOnce(new Error('NOT_FOUND'));
    const res = await setUserRoleAction(fd({ userId: '21', role: 'operator' }));
    expect(res).toMatchObject({ ok: false });
    expect(updateCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// createUserAction — access role at creation time
// ---------------------------------------------------------------------------

describe('createUserAction access role', () => {
  it('creates an operator in ONE step when role=operator', async () => {
    selectQueue.push([]); // email dup check
    selectQueue.push([{ id: 31 }]); // read-back
    const res = await createUserAction(
      fd({ email: 'ops@example.com', name: 'Ops', role: 'operator' })
    );
    expect(res).toMatchObject({ ok: true, kind: 'user_created', role: 'operator' });
    expect(insertCalls[0]).toMatchObject({ role: 'operator' });
    expect(mockedAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'admin.user.created',
        payload: expect.objectContaining({ role: 'operator' }),
      })
    );
  });

  it('defaults to client_user when the field is absent (older form post)', async () => {
    selectQueue.push([]);
    selectQueue.push([{ id: 32 }]);
    const res = await createUserAction(fd({ email: 'a@b.co', name: 'A' }));
    expect(res).toMatchObject({ ok: true, role: 'client_user' });
    expect(insertCalls[0]).toMatchObject({ role: 'client_user' });
  });

  it('defaults to client_user on an empty selection', async () => {
    selectQueue.push([]);
    selectQueue.push([{ id: 33 }]);
    const res = await createUserAction(fd({ email: 'a@b.co', name: 'A', role: '' }));
    expect(res).toMatchObject({ ok: true, role: 'client_user' });
  });

  it('REFUSES to create a founder (or any legacy team role) — no row written', async () => {
    for (const role of ['founder', 'pm', 'nonsense']) {
      const res = await createUserAction(fd({ email: 'x@y.co', name: 'X', role }));
      expect(res, `role ${role}`).toMatchObject({
        ok: false,
        name: new InvalidRoleAssignmentError('unknown_role').name,
      });
    }
    expect(insertCalls).toHaveLength(0);
    expect(mockedAuditLog).not.toHaveBeenCalled();
  });
});
