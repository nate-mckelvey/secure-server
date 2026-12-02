/**
 * Unit tests for the /admin/user-types Server Actions.
 *
 * Mocks `@client/db` (select/insert/update chains), `requireFounder`,
 * `auditLog`, `logger`, Sentry, and `revalidatePath` so the action logic is
 * exercised in isolation (mirrors mcp-api-keys/actions.test.ts).
 *
 * Coverage:
 *   - createUserTypeAction happy path → insert + audit + revalidate
 *   - createUserTypeAction bad key format / duplicate key / empty label
 *   - createUserTypeAction agent id: empty → null; junk → InvalidAgentIdError
 *   - updateUserTypeAction happy path (key immutable, changes in audit payload)
 *   - updateUserTypeAction missing row → UserTypeNotFoundError
 *   - setUserTypeActiveAction activate + deactivate audit kinds
 *   - founder gate propagation (requireFounder throws → error result)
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

import type * as ClientShared from '@client/shared';
vi.mock('@client/shared', async () => {
  const actual = await vi.importActual<typeof ClientShared>('@client/shared');
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    adminScopedQuery: <T>(_opts: unknown, fn: () => Promise<T> | T) => Promise.resolve(fn()),
  };
});

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

// Sequential select results: each `db.select(...).from(...).where(...).limit(...)`
// resolves the next queued rows array (actions issue several selects per call).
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
  userTypes: { id: {}, typeKey: {}, label: {}, devjockAgentId: {}, active: {} },
  eq: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Imports under test
// ---------------------------------------------------------------------------

import { createUserTypeAction, updateUserTypeAction, setUserTypeActiveAction } from './actions';
import {
  UserTypeNotFoundError,
  InvalidTypeKeyError,
  InvalidLabelError,
  InvalidAgentIdError,
} from './_lib/action-types';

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
// createUserTypeAction
// ---------------------------------------------------------------------------

describe('createUserTypeAction', () => {
  it('creates a type: insert + audit + revalidate; key lowercased', async () => {
    selectQueue.push([]); // dup check → none
    selectQueue.push([{ id: 11 }]); // read-back
    const res = await createUserTypeAction(
      fd({
        typeKey: 'Accounting',
        label: 'Accounting',
        description: 'AR/AP',
        devjockAgentId: '401',
      })
    );
    expect(res).toMatchObject({ ok: true, kind: 'created', userTypeId: 11, typeKey: 'accounting' });
    expect(insertCalls[0]).toMatchObject({
      typeKey: 'accounting',
      label: 'Accounting',
      description: 'AR/AP',
      devjockAgentId: 401,
    });
    expect(mockedAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'admin.user_type.created', targetId: 11 })
    );
    expect(mockedRevalidate).toHaveBeenCalledWith('/admin/user-types');
  });

  it('empty agent id → null (portal-default routing)', async () => {
    selectQueue.push([]);
    selectQueue.push([{ id: 12 }]);
    const res = await createUserTypeAction(
      fd({ typeKey: 'ops', label: 'Operations', devjockAgentId: '' })
    );
    expect(res.ok).toBe(true);
    expect(insertCalls[0]).toMatchObject({ devjockAgentId: null });
  });

  it('rejects a malformed key', async () => {
    const res = await createUserTypeAction(fd({ typeKey: '9bad key!', label: 'X' }));
    expect(res).toMatchObject({ ok: false, name: new InvalidTypeKeyError('bad_format').name });
    expect(insertCalls).toHaveLength(0);
  });

  it('rejects a duplicate key', async () => {
    selectQueue.push([{ id: 3 }]); // dup check hit
    const res = await createUserTypeAction(fd({ typeKey: 'ops', label: 'Operations' }));
    expect(res).toMatchObject({ ok: false, name: 'InvalidTypeKeyError' });
    expect((res as { message: string }).message).toMatch(/already exists/);
    expect(insertCalls).toHaveLength(0);
  });

  it('rejects an empty label', async () => {
    const res = await createUserTypeAction(fd({ typeKey: 'ops', label: '   ' }));
    expect(res).toMatchObject({ ok: false, name: new InvalidLabelError('empty').name });
  });

  it('rejects a non-numeric agent id', async () => {
    const res = await createUserTypeAction(
      fd({ typeKey: 'ops', label: 'Operations', devjockAgentId: 'abc' })
    );
    expect(res).toMatchObject({ ok: false, name: new InvalidAgentIdError('abc').name });
  });

  it('propagates the founder gate as an error result', async () => {
    mockedRequireFounder.mockRejectedValue(new Error('NEXT_NOT_FOUND'));
    const res = await createUserTypeAction(fd({ typeKey: 'ops', label: 'Operations' }));
    expect(res.ok).toBe(false);
    expect(insertCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// updateUserTypeAction
// ---------------------------------------------------------------------------

describe('updateUserTypeAction', () => {
  const ROW = {
    id: 5,
    typeKey: 'accounting',
    label: 'Accounting',
    description: null,
    devjockAgentId: null,
    active: true,
  };

  it('updates label/description/agent id; key untouched; changes audited', async () => {
    selectQueue.push([ROW]);
    const res = await updateUserTypeAction(
      fd({
        userTypeId: '5',
        label: 'Accounting & Finance',
        description: 'AR/AP',
        devjockAgentId: '402',
      })
    );
    expect(res).toMatchObject({ ok: true, kind: 'updated', userTypeId: 5, typeKey: 'accounting' });
    expect(updateCalls[0]).toMatchObject({
      label: 'Accounting & Finance',
      description: 'AR/AP',
      devjockAgentId: 402,
    });
    const auditPayload = mockedAuditLog.mock.calls[0]![0].payload;
    expect(auditPayload.typeKey).toBe('accounting');
    expect(auditPayload.changes.devjockAgentId).toEqual({ from: null, to: 402 });
  });

  it('missing row → UserTypeNotFoundError result', async () => {
    selectQueue.push([]);
    const res = await updateUserTypeAction(fd({ userTypeId: '99', label: 'X' }));
    expect(res).toMatchObject({ ok: false, name: new UserTypeNotFoundError(99).name });
    expect(updateCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// setUserTypeActiveAction
// ---------------------------------------------------------------------------

describe('setUserTypeActiveAction', () => {
  const ROW = { id: 6, typeKey: 'ops', label: 'Operations', active: true };

  it('deactivates: active=false write + deactivated audit kind', async () => {
    selectQueue.push([ROW]);
    const res = await setUserTypeActiveAction(fd({ userTypeId: '6', active: '0' }));
    expect(res).toMatchObject({ ok: true, kind: 'deactivated', typeKey: 'ops' });
    expect(updateCalls[0]).toMatchObject({ active: false });
    expect(mockedAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'admin.user_type.deactivated' })
    );
  });

  it('activates: active=true write + activated audit kind', async () => {
    selectQueue.push([{ ...ROW, active: false }]);
    const res = await setUserTypeActiveAction(fd({ userTypeId: '6', active: '1' }));
    expect(res).toMatchObject({ ok: true, kind: 'activated' });
    expect(updateCalls[0]).toMatchObject({ active: true });
  });

  it('missing row → UserTypeNotFoundError result', async () => {
    selectQueue.push([]);
    const res = await setUserTypeActiveAction(fd({ userTypeId: '42', active: '1' }));
    expect(res).toMatchObject({ ok: false, name: new UserTypeNotFoundError(42).name });
    expect(updateCalls).toHaveLength(0);
  });
});
