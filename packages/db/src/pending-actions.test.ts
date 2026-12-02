/**
 * packages/db/src/pending-actions.test.ts
 *
 * R3 — unit tests for the createPendingAction writeable helper (the
 * held-action producer API): input validation branches, insertId return
 * path, and the never-throws discipline. Lifecycle CHECK-constraint
 * behavior is proven in pending-actions-constraints.integration.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  insertValues: vi.fn(),
}));

vi.mock('./index', () => ({
  db: {
    insert: (_table: unknown) => ({
      values: (vals: unknown) => mocks.insertValues(vals),
    }),
  },
}));

import {
  createPendingAction,
  KNOWN_PENDING_ACTION_TYPES,
  PENDING_ACTION_CHECK_VIOLATED_ERRNO,
} from './pending-actions';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.insertValues.mockResolvedValue([{ insertId: 42 }, undefined]);
});

describe('createPendingAction', () => {
  it('inserts a pending row and returns the insertId', async () => {
    const result = await createPendingAction({
      actionType: KNOWN_PENDING_ACTION_TYPES.agent_propose_revision,
      proposerUserId: 7,
      proposalJson: { target: 'homepage-hero', summary: 'tighten copy' },
    });
    expect(result).toEqual({ ok: true, pendingActionId: 42 });
    const vals = mocks.insertValues.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(vals.actionType).toBe('agent.propose_revision');
    expect(vals.status).toBe('pending');
    expect(vals.proposerUserId).toBe(7);
    expect(vals.proposedAt).toBeInstanceOf(Date);
  });

  it('rejects an empty actionType without touching the DB', async () => {
    const result = await createPendingAction({
      actionType: '   ',
      proposerUserId: 7,
      proposalJson: {},
    });
    expect(result.ok).toBe(false);
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });

  it('rejects an over-long actionType (varchar(100))', async () => {
    const result = await createPendingAction({
      actionType: 'x'.repeat(101),
      proposerUserId: 7,
      proposalJson: {},
    });
    expect(result.ok).toBe(false);
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });

  it('rejects a non-positive proposerUserId', async () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      const result = await createPendingAction({
        actionType: 'x',
        proposerUserId: bad,
        proposalJson: {},
      });
      expect(result.ok).toBe(false);
    }
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });

  it('returns ok:false when the insert yields no id', async () => {
    mocks.insertValues.mockResolvedValueOnce([{}, undefined]);
    const result = await createPendingAction({
      actionType: 'x',
      proposerUserId: 7,
      proposalJson: {},
    });
    expect(result).toEqual({ ok: false, error: 'insert returned no id' });
  });

  it('never throws — a DB error becomes {ok:false}', async () => {
    mocks.insertValues.mockRejectedValueOnce(new Error('connection lost'));
    const result = await createPendingAction({
      actionType: 'x',
      proposerUserId: 7,
      proposalJson: {},
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toContain('connection lost');
  });

  it('pins the CHECK-violation errno constant (MySQL 3819)', () => {
    expect(PENDING_ACTION_CHECK_VIOLATED_ERRNO).toBe(3819);
  });
});
