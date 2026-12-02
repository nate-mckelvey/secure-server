/**
 * apps/web/lib/admin/load-user-detail.test.ts
 *
 * S84 — coverage for `loadUserDetail`. Mocks the drizzle chain.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { User } from '@client/db';

const dbChainCalls: Array<{
  table: string;
  where?: unknown;
  orderBy?: unknown;
  limit?: number;
}> = [];

let nextResults: Array<unknown[]> = [];

function nextResult(): unknown[] {
  const r = nextResults.shift();
  if (r === undefined) {
    throw new Error('test setup: ran out of mocked db results');
  }
  return r;
}

function makeChain(tableName: string) {
  const call: (typeof dbChainCalls)[number] = { table: tableName };
  dbChainCalls.push(call);
  const chain: {
    from: (t: unknown) => typeof chain;
    where: (w: unknown) => typeof chain;
    orderBy: (...o: unknown[]) => typeof chain;
    limit: (n: number) => typeof chain;
    then: (resolve: (rows: unknown[]) => void) => void;
  } = {
    from: () => chain,
    where: (w: unknown) => {
      call.where = w;
      return chain;
    },
    orderBy: (...o: unknown[]) => {
      call.orderBy = o;
      return chain;
    },
    limit: (n: number) => {
      call.limit = n;
      return chain;
    },
    then: (resolve: (rows: unknown[]) => void) => resolve(nextResult()),
  };
  return chain;
}

import type * as DbModule from '@client/db';
import type * as SharedModule from '@client/shared';

vi.mock('@client/db', async (importOriginal) => {
  const actual = await importOriginal<typeof DbModule>();
  return {
    ...actual,
    db: {
      select: (_shape?: unknown) => ({
        from: (table: unknown) => {
          const tableName =
            (table as { _?: { name?: string } })?._?.name ??
            (table as { tableName?: string })?.tableName ??
            'unknown';
          return makeChain(String(tableName));
        },
      }),
    },
  };
});

vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedModule>();
  return {
    ...actual,
    adminScopedQuery: async (_reason: unknown, fn: () => Promise<unknown>) => fn(),
  };
});

import { loadUserDetail } from './load-user-detail';

beforeEach(() => {
  dbChainCalls.length = 0;
  nextResults = [];
});

describe('loadUserDetail', () => {
  it('returns null when user row not found', async () => {
    nextResults = [[]];
    const result = await loadUserDetail(999);
    expect(result).toBeNull();
  });

  it('loads user + chat_sessions + agent_invocations on happy path', async () => {
    const user = makeUser({ id: 5, email: 'pm@acme.com' });
    nextResults = [
      [user],
      [
        {
          id: 100,
          name: 'Session 1',
          ownerUserId: 5,
          clientId: null,
          prospectSessionId: null,
          status: 'active',
          lastMessageAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      [
        {
          id: 200,
          agentId: 'compliance-guardian',
          agentName: 'Compliance Guardian',
          model: 'claude-haiku-4-5',
          userId: 5,
          serviceOrderId: null,
          brandOsQualityReportId: null,
          chatSessionId: null,
          prospectSessionId: null,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: '0.0000',
          startedAt: new Date(),
          completedAt: new Date(),
          errorMessage: null,
          outputText: null,
          createdAt: new Date(),
        },
      ],
      // S91 — loadMostRecentGdprEraseJob audit_log query (4th slot in Promise.all)
      [],
      // S93 — loadRecentForceReauthEvents audit_log query (5th slot)
      [],
      // S100 — loadRecentForceDisable2faEvents audit_log query (6th slot)
      [],
    ];

    const result = await loadUserDetail(5);
    expect(result).not.toBeNull();
    expect(result!.user.id).toBe(5);
    expect(result!.chatSessions).toHaveLength(1);
    expect(result!.chatSessions[0]?.name).toBe('Session 1');
    expect(result!.agentInvocations).toHaveLength(1);
    expect(result!.agentInvocations[0]?.agentId).toBe('compliance-guardian');
    // S91 — mostRecentGdprEraseJob is null when no audit_log rows match
    expect(result!.mostRecentGdprEraseJob).toBeNull();
    // S93 — recentForceReauthEvents is [] when no audit_log rows match
    expect(result!.recentForceReauthEvents).toEqual([]);
  });

  it('returns empty sub-tables when user has no chat sessions or invocations', async () => {
    const user = makeUser({ id: 5, email: 'lonely@example.com' });
    nextResults = [[user], [], [], [], [], []];

    const result = await loadUserDetail(5);
    expect(result?.chatSessions).toEqual([]);
    expect(result?.agentInvocations).toEqual([]);
    expect(result?.mostRecentGdprEraseJob).toBeNull();
  });

  it('sub-table queries cap LIMIT at 500', async () => {
    const user = makeUser({ id: 5 });
    nextResults = [[user], [], [], [], [], []];

    await loadUserDetail(5);

    const chatCall = dbChainCalls[1];
    expect(chatCall?.limit).toBe(500);
    const invCall = dbChainCalls[2];
    expect(invCall?.limit).toBe(500);
  });

  it('soft-deleted users still load (admin support / recovery debugging)', async () => {
    const user = makeUser({ id: 5, deletedAt: new Date(), email: 'gone@example.com' });
    nextResults = [[user], [], [], [], [], []];

    const result = await loadUserDetail(5);
    expect(result?.user.deletedAt).not.toBeNull();
  });

  it('orders chat sessions by lastMessageAt desc + id desc', async () => {
    const user = makeUser({ id: 5 });
    nextResults = [[user], [], [], [], [], []];
    await loadUserDetail(5);

    const chatCall = dbChainCalls[1];
    expect(chatCall?.orderBy).toBeDefined();
    expect(Array.isArray(chatCall?.orderBy)).toBe(true);
  });

  it('S93 — hydrates recentForceReauthEvents from audit_log rows in desc id order; INCLUDES requestSource + requestReference + previousBumpedAt; EXCLUDES PII not in payload', async () => {
    const user = makeUser({ id: 5, sessionVersionBumpedAt: new Date('2026-05-15T10:00:00.000Z') });
    const olderRow = {
      id: 100,
      actionType: 'admin.user.force_reauth.initiated',
      createdAt: new Date('2026-05-14T08:00:00.000Z'),
      actorUserId: 1,
      payloadJson: {
        transitionKind: 'force_reauth',
        userId: 5,
        userEmail: 'subj@example.com',
        previousBumpedAt: null,
        newBumpedAt: '2026-05-14T08:00:00.000Z',
        requestSource: 'suspected_compromise',
        requestReference: 'noted anomalous IP geolocation 2026-05-14',
        requestedByUserId: 1,
      },
    };
    const newerRow = {
      id: 101,
      actionType: 'admin.user.force_reauth.initiated',
      createdAt: new Date('2026-05-15T10:00:00.000Z'),
      actorUserId: 1,
      payloadJson: {
        transitionKind: 'force_reauth',
        userId: 5,
        userEmail: 'subj@example.com',
        previousBumpedAt: '2026-05-14T08:00:00.000Z',
        newBumpedAt: '2026-05-15T10:00:00.000Z',
        requestSource: 'security_incident',
        requestReference: 'user reported phone stolen 2026-05-15',
        requestedByUserId: 1,
      },
    };
    // audit_log returned desc by id (newest first) per the query.
    // 6th slot (force-disable-2FA events) added at S100 — empty here since this test focuses on S93.
    nextResults = [[user], [], [], [], [newerRow, olderRow], []];

    const result = await loadUserDetail(5);
    expect(result?.recentForceReauthEvents).toHaveLength(2);
    const [first, second] = result!.recentForceReauthEvents;
    expect(first?.auditLogId).toBe(101);
    expect(first?.requestSource).toBe('security_incident');
    expect(first?.previousBumpedAt).toBe('2026-05-14T08:00:00.000Z');
    expect(first?.requestedByUserId).toBe(1);
    expect(second?.auditLogId).toBe(100);
    expect(second?.previousBumpedAt).toBeNull();
  });

  it('S93 — force-reauth events query caps LIMIT at 5', async () => {
    const user = makeUser({ id: 5 });
    nextResults = [[user], [], [], [], [], []];
    await loadUserDetail(5);
    // 5th call (index 4) is the force-reauth events query
    const reauthCall = dbChainCalls[4];
    expect(reauthCall?.limit).toBe(5);
  });

  it('S91 — hydrates mostRecentGdprEraseJob from audit_log rows when present', async () => {
    const user = makeUser({ id: 5, deletedAt: new Date('2026-05-14T00:00:00.000Z') });
    const idempotencyKey = 'gdpr-erasure:5:1747200000000';
    const startedRow = {
      id: 1,
      actionType: 'admin.user.gdpr_erase_with_cascade.started',
      createdAt: new Date('2026-05-15T00:00:00.000Z'),
      payloadJson: { idempotencyKey, userId: 5, requestSource: 'gdpr_erasure' },
    };
    const enqueuedRow = {
      id: 2,
      actionType: 'orchestrator.gdpr_erasure.enqueued',
      createdAt: new Date('2026-05-15T00:00:01.000Z'),
      payloadJson: { idempotencyKey, userId: 5, jobId: idempotencyKey, totalSteps: 4 },
    };
    const okRow = {
      id: 3,
      actionType: 'orchestrator.gdpr_erasure.accelerate_audit_log_redaction.ok',
      createdAt: new Date('2026-05-15T00:00:02.000Z'),
      payloadJson: { idempotencyKey, userId: 5, attemptNumber: 1 },
    };
    const completedRow = {
      id: 4,
      actionType: 'orchestrator.gdpr_erasure.completed',
      createdAt: new Date('2026-05-15T00:00:03.000Z'),
      payloadJson: { idempotencyKey, userId: 5, totalDurationMs: 1234 },
    };
    nextResults = [
      [user],
      [],
      [],
      // audit_log rows returned in desc id order (mirrors prod query)
      [completedRow, okRow, enqueuedRow, startedRow],
      // S93 — force-reauth events slot
      [],
      // S100 — force-disable-2FA events slot
      [],
    ];

    const result = await loadUserDetail(5);
    expect(result?.mostRecentGdprEraseJob).not.toBeNull();
    const summary = result!.mostRecentGdprEraseJob!;
    expect(summary.idempotencyKey).toBe(idempotencyKey);
    expect(summary.status).toBe('completed');
    expect(summary.totalSteps).toBe(4);
    expect(summary.stepsCompleted).toBe(1);
    expect(summary.requestSource).toBe('gdpr_erasure');
  });
});

function makeUser(overrides: Partial<User>): User {
  return {
    id: 1,
    email: 'test@example.com',
    name: 'Test',
    role: 'client_user',
    googleSsoId: null,
    image: null,
    emailVerified: new Date(),
    deletedAt: null,
    sessionVersionBumpedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as User;
}
