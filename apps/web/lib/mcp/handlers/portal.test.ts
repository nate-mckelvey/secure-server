/**
 * apps/web/lib/mcp/handlers/portal.test.ts
 *
 * R5 — unit tests for the day-one portal tools: identity resolution
 * (unknown/anonymous session → structured error, never cross-user data),
 * validation branches, and the held-not-executed contract of propose_revision.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  sessionRows: vi.fn(),
  pendingRows: vi.fn(),
  createPendingAction: vi.fn(),
  loadUserUsage: vi.fn(),
  loadSpendCeilingsConfig: vi.fn(),
}));

vi.mock('@client/db', () => ({
  db: {
    select: (_cols?: unknown) => ({
      from: (_table: unknown) => ({
        where: (_w: unknown) => {
          const chain = {
            limit: (_n: number) => mocks.sessionRows(),
            orderBy: (..._o: unknown[]) => ({ limit: (_n: number) => mocks.pendingRows() }),
          };
          return chain;
        },
      }),
    }),
  },
  chatSessions: { id: 'id', ownerUserId: 'ownerUserId' },
  pendingActions: {
    id: 'id',
    actionType: 'actionType',
    status: 'status',
    decisionReason: 'decisionReason',
    proposedAt: 'proposedAt',
    decidedAt: 'decidedAt',
    proposerUserId: 'proposerUserId',
  },
  createPendingAction: (...args: unknown[]) => mocks.createPendingAction(...args),
  KNOWN_PENDING_ACTION_TYPES: { agent_propose_revision: 'agent.propose_revision' },
  desc: (c: unknown) => c,
  eq: (a: unknown, b: unknown) => [a, b],
}));

vi.mock('@client/shared', () => ({
  adminScopedQuery: (_reason: string, fn: () => Promise<unknown>) => fn(),
  loadSpendCeilingsConfig: () => mocks.loadSpendCeilingsConfig(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/usage/load-user-usage', () => ({
  loadUserUsage: (...args: unknown[]) => mocks.loadUserUsage(...args),
}));

import {
  handleGetMyRequests,
  handleGetMyUsage,
  handleProposeRevision,
  resolveSessionOwnerUserId,
} from './portal';
import { mintChatTurnCapability } from '../turn-capability';

/** A genuine capability for this chat session, issued to user 42 (the seeded owner). */
const turn = (chatSessionId: number, userId = 42) =>
  mintChatTurnCapability({ chatSessionId, userId });

function payloadOf(result: { ok: boolean }): Record<string, unknown> {
  const r = result as {
    ok: true;
    result: { content: Array<{ text: string }>; isError: boolean };
  };
  return JSON.parse(r.result.content[0]!.text) as Record<string, unknown>;
}

const emptyTotals = { costUsd: 0, invocations: 0, inputTokens: 0, outputTokens: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sessionRows.mockResolvedValue([{ ownerUserId: 42 }]);
  mocks.pendingRows.mockResolvedValue([]);
  mocks.createPendingAction.mockResolvedValue({ ok: true, pendingActionId: 9 });
  mocks.loadSpendCeilingsConfig.mockReturnValue({ monthlyBudgetUsd: null });
  mocks.loadUserUsage.mockResolvedValue({
    rows: [],
    totalRowCount: 0,
    currentMonth: { ...emptyTotals, costUsd: 0.00168859, invocations: 1 },
    priorMonth: emptyTotals,
    allTime: { ...emptyTotals, costUsd: 0.00168859, invocations: 1 },
    currentMonthLabel: '2026-08',
    priorMonthLabel: '2026-07',
  });
});

describe('resolveSessionOwnerUserId', () => {
  it('resolves the owner of a signed-in session', async () => {
    expect(await resolveSessionOwnerUserId(5)).toBe(42);
  });

  it('returns null for an unknown session', async () => {
    mocks.sessionRows.mockResolvedValueOnce([]);
    expect(await resolveSessionOwnerUserId(999)).toBeNull();
  });

  it('returns null for an anonymous (ownerless) session', async () => {
    mocks.sessionRows.mockResolvedValueOnce([{ ownerUserId: null }]);
    expect(await resolveSessionOwnerUserId(5)).toBeNull();
  });
});

describe('turn capability identity (S4)', () => {
  it('LOAD-BEARING: a bare chat_session_id is no longer accepted as identity', async () => {
    const result = await handleGetMyUsage({ chat_session_id: 5 });
    expect(result.ok).toBe(false);
    expect(mocks.loadUserUsage).not.toHaveBeenCalled();
  });

  it('LOAD-BEARING: a capability issued to another user cannot read this session', async () => {
    const payload = payloadOf(await handleGetMyUsage({ chat_capability: turn(5, 7) }));
    expect(payload.status).toBe('unresolved_session');
    expect(mocks.loadUserUsage).not.toHaveBeenCalled();
  });

  it('rejects a forged capability', async () => {
    const forged = turn(5).replace(/\.[^.]+$/, '.forged');
    const payload = payloadOf(await handleGetMyUsage({ chat_capability: forged }));
    expect(payload.status).toBe('unresolved_session');
  });
});

describe('handleGetMyUsage', () => {
  it('returns ledger totals + budget for the resolved user', async () => {
    mocks.loadSpendCeilingsConfig.mockReturnValue({ monthlyBudgetUsd: '150' });
    const result = await handleGetMyUsage({ chat_capability: turn(5) });
    const payload = payloadOf(result);
    expect(payload.status).toBe('ok');
    expect((payload.current_month as { cost_usd: number }).cost_usd).toBeCloseTo(0.00168859, 10);
    expect(payload.monthly_budget_usd).toBe('150');
    expect(mocks.loadUserUsage).toHaveBeenCalledWith(42);
  });

  it('rejects a missing chat_capability', async () => {
    const result = await handleGetMyUsage({});
    expect(result.ok).toBe(false);
  });

  it('returns unresolved_session for an anonymous session (never cross-user data)', async () => {
    mocks.sessionRows.mockResolvedValueOnce([{ ownerUserId: null }]);
    const result = await handleGetMyUsage({ chat_capability: turn(5) });
    const payload = payloadOf(result);
    expect(payload.status).toBe('unresolved_session');
    expect(mocks.loadUserUsage).not.toHaveBeenCalled();
  });
});

describe('handleGetMyRequests', () => {
  it('lists the resolved user’s requests', async () => {
    mocks.pendingRows.mockResolvedValueOnce([
      {
        id: 3,
        actionType: 'agent.propose_revision',
        status: 'pending',
        decisionReason: null,
        proposedAt: new Date('2026-08-13T00:00:00Z'),
        decidedAt: null,
      },
    ]);
    const result = await handleGetMyRequests({ chat_capability: turn(5) });
    const payload = payloadOf(result);
    expect(payload.status).toBe('ok');
    const requests = payload.requests as Array<Record<string, unknown>>;
    expect(requests).toHaveLength(1);
    expect(requests[0]!.status).toBe('pending');
  });

  it('unresolved session → structured error', async () => {
    mocks.sessionRows.mockResolvedValueOnce([]);
    const result = await handleGetMyRequests({ chat_capability: turn(77) });
    expect(payloadOf(result).status).toBe('unresolved_session');
  });
});

describe('handleProposeRevision', () => {
  const validArgs = {
    chat_capability: turn(5),
    target: 'homepage hero',
    summary: 'Tighten the copy',
    proposed_content: 'New hero copy here.',
  };

  it('writes a HELD pending action and reports held (never executes)', async () => {
    const result = await handleProposeRevision(validArgs);
    const payload = payloadOf(result);
    expect(payload.status).toBe('held');
    expect(payload.pending_action_id).toBe(9);
    const call = mocks.createPendingAction.mock.calls[0]![0] as Record<string, unknown>;
    expect(call.actionType).toBe('agent.propose_revision');
    expect(call.proposerUserId).toBe(42);
    expect((call.proposalJson as { target: string }).target).toBe('homepage hero');
  });

  it('requires target/summary/proposed_content', async () => {
    for (const missing of ['target', 'summary', 'proposed_content']) {
      const args = { ...validArgs, [missing]: '' };
      const result = await handleProposeRevision(args);
      expect(result.ok).toBe(false);
    }
    expect(mocks.createPendingAction).not.toHaveBeenCalled();
  });

  it('degrades safely when the insert fails — nothing executed, honest error', async () => {
    mocks.createPendingAction.mockResolvedValueOnce({ ok: false, error: 'db down' });
    const result = await handleProposeRevision(validArgs);
    const payload = payloadOf(result);
    expect(payload.status).toBe('error');
    expect(String(payload.error_detail)).toMatch(/Nothing was executed/);
  });

  it('unresolved session → structured error before any write', async () => {
    mocks.sessionRows.mockResolvedValueOnce([]);
    const result = await handleProposeRevision(validArgs);
    expect(payloadOf(result).status).toBe('unresolved_session');
    expect(mocks.createPendingAction).not.toHaveBeenCalled();
  });
});
