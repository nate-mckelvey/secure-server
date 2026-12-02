/**
 * packages/scheduler-jobs/src/handlers/founder-cost-digest.test.ts
 *
 * R7 — unit coverage for the founder cost digest:
 *   - pure window math (previous full ET day + trailing 7-day window,
 *     including both DST transitions),
 *   - pure digest computation from fake grouped rows (totals, top-5 cut,
 *     real-vs-estimate usage_source split, error count),
 *   - anomaly boundary cases (exact 3x, just-below, absolute floor,
 *     zero-trailing-average),
 *   - subject/body rendering ([ANOMALY] prefix),
 *   - deps-injected orchestration outcomes (sent / already-sent dedup /
 *     no recipients / email dormant skip / send-failed / never-throws).
 *
 * The DB-touching default deps are exercised by typecheck only — the
 * orchestrator is driven end-to-end here through injected fakes, per the
 * repo's deps-injection convention.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import type * as ClientShared from '@client/shared';

const mocks = vi.hoisted(() => ({
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof ClientShared>();
  return {
    ...actual,
    adminScopedQuery: (_reason: unknown, fn: () => Promise<unknown>) => fn(),
    logger: {
      info: (...args: unknown[]) => mocks.loggerInfo(...args),
      warn: (...args: unknown[]) => mocks.loggerWarn(...args),
      error: (...args: unknown[]) => mocks.loggerError(...args),
    },
  };
});

vi.mock('@client/db', () => ({
  db: {},
  agentInvocations: {},
  auditLog: {},
  users: {},
}));

import {
  ANOMALY_FLOOR_USD,
  computeDigestWindows,
  computeFounderCostDigest,
  formatUsd,
  isAnomalousSpend,
  renderFounderCostDigestEmailText,
  runFounderCostDigest,
  sanitizeAuditText,
  type AgentSourceAggRow,
  type FounderCostDigestDeps,
} from './founder-cost-digest';

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Window math
// ---------------------------------------------------------------------------

describe('computeDigestWindows', () => {
  it('computes the previous full ET day + trailing window (EDT, ordinary day)', () => {
    // 06:15 ET on 2026-08-12 (the natural cron tick moment).
    const w = computeDigestWindows(new Date('2026-08-12T10:15:00Z'));
    expect(w.digestDate).toBe('2026-08-11');
    expect(w.dayStartMs).toBe(Date.UTC(2026, 7, 11, 4)); // 00:00 EDT (UTC-4)
    expect(w.dayEndMs).toBe(Date.UTC(2026, 7, 12, 4));
    expect(w.trailingStartMs).toBe(Date.UTC(2026, 7, 4, 4)); // 7 ET days earlier
  });

  it('handles the spring-forward transition (digest day is 23 hours long)', () => {
    // 2026-03-08 is the US spring-forward date; ticking on 2026-03-09.
    const w = computeDigestWindows(new Date('2026-03-09T10:15:00Z'));
    expect(w.digestDate).toBe('2026-03-08');
    expect(w.dayStartMs).toBe(Date.UTC(2026, 2, 8, 5)); // 00:00 EST (UTC-5)
    expect(w.dayEndMs).toBe(Date.UTC(2026, 2, 9, 4)); // 00:00 EDT (UTC-4)
    expect(w.dayEndMs - w.dayStartMs).toBe(23 * 3600 * 1000);
  });

  it('handles the fall-back transition (digest day is 25 hours long)', () => {
    // 2026-11-01 is the US fall-back date; ticking on 2026-11-02.
    const w = computeDigestWindows(new Date('2026-11-02T11:15:00Z'));
    expect(w.digestDate).toBe('2026-11-01');
    expect(w.dayStartMs).toBe(Date.UTC(2026, 10, 1, 4)); // 00:00 EDT
    expect(w.dayEndMs).toBe(Date.UTC(2026, 10, 2, 5)); // 00:00 EST
    expect(w.dayEndMs - w.dayStartMs).toBe(25 * 3600 * 1000);
  });
});

// ---------------------------------------------------------------------------
// Pure digest computation
// ---------------------------------------------------------------------------

/** 7 distinct agents; 'orchestrator' split across both usage sources. */
function fakeAggRows(): AgentSourceAggRow[] {
  return [
    {
      agentId: 'orchestrator',
      usageSource: 'devjock_billing',
      costUsd: '0.90000000',
      invocationCount: 20,
      errorCount: 1,
    },
    {
      agentId: 'orchestrator',
      usageSource: 'char_based',
      costUsd: '0.10000000',
      invocationCount: 2,
      errorCount: 0,
    },
    {
      agentId: 'writer',
      usageSource: 'devjock_billing',
      costUsd: '0.30000000',
      invocationCount: 10,
      errorCount: 2,
    },
    { agentId: 'a3', usageSource: null, costUsd: '0.05000000', invocationCount: 1, errorCount: 0 },
    {
      agentId: 'a4',
      usageSource: 'devjock_billing',
      costUsd: '0.04000000',
      invocationCount: 1,
      errorCount: 0,
    },
    {
      agentId: 'a5',
      usageSource: 'devjock_billing',
      costUsd: '0.03000000',
      invocationCount: 1,
      errorCount: 0,
    },
    {
      agentId: 'a6',
      usageSource: 'devjock_billing',
      costUsd: '0.02000000',
      invocationCount: 1,
      errorCount: 0,
    },
    {
      agentId: 'a7',
      usageSource: 'devjock_billing',
      costUsd: '0.01000000',
      invocationCount: 1,
      errorCount: 1,
    },
  ];
}

describe('computeFounderCostDigest', () => {
  it('folds grouped rows into totals, top-5 agents, and the source split', () => {
    const digest = computeFounderCostDigest({
      digestDate: '2026-08-11',
      aggRows: fakeAggRows(),
      trailingTotalUsd: '7.00000000', // avg $1.00/day
    });

    expect(digest.totalCostUsd).toBeCloseTo(1.45, 8);
    expect(digest.invocationCount).toBe(37);
    expect(digest.errorCount).toBe(4);

    // 'orchestrator' merged across its two usage_source rows; top-5 cut.
    expect(digest.topAgents.map((a) => a.agentId)).toEqual([
      'orchestrator',
      'writer',
      'a3',
      'a4',
      'a5',
    ]);
    expect(digest.topAgents[0]).toEqual({
      agentId: 'orchestrator',
      costUsd: expect.closeTo(1.0, 8) as number,
      invocationCount: 22,
    });
    expect(digest.otherAgentsCount).toBe(2);
    expect(digest.otherAgentsCostUsd).toBeCloseTo(0.03, 8);

    // real vs estimate: char_based + NULL both count as estimate.
    expect(digest.realCostUsd).toBeCloseTo(1.3, 8);
    expect(digest.realInvocationCount).toBe(34);
    expect(digest.estimatedCostUsd).toBeCloseTo(0.15, 8);
    expect(digest.estimatedInvocationCount).toBe(3);

    expect(digest.trailingDailyAvgUsd).toBeCloseTo(1.0, 8);
    expect(digest.anomaly).toBe(false);
    expect(digest.subject).toBe('Founder cost digest — 2026-08-11 — $1.45');
  });

  it('flags the anomaly + prefixes the subject when spend >= 3x trailing average', () => {
    const digest = computeFounderCostDigest({
      digestDate: '2026-08-11',
      aggRows: fakeAggRows(), // $1.45
      trailingTotalUsd: '3.38333333', // avg ≈ $0.4833/day; 3x ≈ $1.45
    });
    expect(digest.anomaly).toBe(true);
    expect(digest.subject.startsWith('[ANOMALY] Founder cost digest — 2026-08-11')).toBe(true);
  });

  it('handles an empty day (no invocations) without flagging', () => {
    const digest = computeFounderCostDigest({
      digestDate: '2026-08-11',
      aggRows: [],
      trailingTotalUsd: 0,
    });
    expect(digest.totalCostUsd).toBe(0);
    expect(digest.invocationCount).toBe(0);
    expect(digest.topAgents).toEqual([]);
    expect(digest.anomaly).toBe(false);
    expect(digest.subject).toBe('Founder cost digest — 2026-08-11 — $0.00');
  });
});

describe('isAnomalousSpend — boundary cases', () => {
  it('flags at exactly 3x the trailing average (when over the floor)', () => {
    expect(isAnomalousSpend(1.5, 0.5)).toBe(true);
  });
  it('does not flag just below 3x', () => {
    expect(isAnomalousSpend(1.4999, 0.5)).toBe(false);
  });
  it('never flags under the absolute floor, regardless of ratio', () => {
    expect(isAnomalousSpend(0.49, 0.01)).toBe(false);
    expect(isAnomalousSpend(0.49, 0)).toBe(false);
  });
  it('flags at exactly the floor when the trailing average is zero (cold start)', () => {
    expect(isAnomalousSpend(ANOMALY_FLOOR_USD, 0)).toBe(true);
  });
});

describe('formatUsd', () => {
  it('renders 2 decimals when sub-cent digits are zero, else 4', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.5)).toBe('$0.50');
    expect(formatUsd(1)).toBe('$1.00');
    expect(formatUsd(0.0004)).toBe('$0.0004');
    expect(formatUsd(1.2345)).toBe('$1.2345');
  });
});

describe('renderFounderCostDigestEmailText', () => {
  it('renders totals, top agents, the remainder line, and the source split', () => {
    const digest = computeFounderCostDigest({
      digestDate: '2026-08-11',
      aggRows: fakeAggRows(),
      trailingTotalUsd: '7.00000000',
    });
    const body = renderFounderCostDigestEmailText(digest);
    expect(body).toContain('Founder cost digest for 2026-08-11 (America/New_York day)');
    expect(body).toContain('$1.45 across 37 agent invocation(s)');
    expect(body).toContain('4 invocation(s) with an error');
    expect(body).toContain('orchestrator');
    expect(body).toContain('(+ 2 more agent(s), $0.03)');
    expect(body).toContain('real (devjock_billing)');
    expect(body).toContain('estimated (char_based/legacy)');
    expect(body).toContain('Anomaly:         none');
  });

  it('renders the FLAGGED anomaly line when flagged', () => {
    const digest = computeFounderCostDigest({
      digestDate: '2026-08-11',
      aggRows: fakeAggRows(),
      trailingTotalUsd: 0,
    });
    expect(digest.anomaly).toBe(true);
    expect(renderFounderCostDigestEmailText(digest)).toContain('Anomaly:         FLAGGED');
  });
});

describe('sanitizeAuditText', () => {
  it('scrubs address-shaped text and credential trigger-words', () => {
    const out = sanitizeAuditText('send to alex@example.com failed: bad token / API secret');
    expect(out).not.toContain('@');
    expect(out.toLowerCase()).not.toContain('token');
    expect(out.toLowerCase()).not.toContain('secret');
    expect(out).toContain('[email-redacted]');
  });
});

// ---------------------------------------------------------------------------
// Orchestration (deps-injected)
// ---------------------------------------------------------------------------

function makeDeps(overrides: Partial<FounderCostDigestDeps> = {}): Partial<FounderCostDigestDeps> {
  return {
    now: new Date('2026-08-12T10:15:00Z'),
    env: {},
    fetchAggRows: vi.fn().mockResolvedValue([
      {
        agentId: 'orchestrator',
        usageSource: 'devjock_billing',
        costUsd: '1.00000000',
        invocationCount: 4,
        errorCount: 0,
      },
    ]),
    fetchTrailingTotalUsd: vi.fn().mockResolvedValue('7.00000000'), // avg $1/day → no anomaly
    fetchCeilingEventCounts: vi.fn().mockResolvedValue({ hardCount: 0, warnCount: 0 }),
    fetchFounderRecipients: vi
      .fn()
      .mockResolvedValue([{ email: 'founder@example.com', name: 'Founder' }]),
    wasDigestAlreadySentToday: vi.fn().mockResolvedValue(false),
    recordDigestSent: vi.fn().mockResolvedValue(undefined),
    sendEmailFn: vi
      .fn()
      .mockResolvedValue({ ok: true, provider: 'resend', providerMessageId: 'msg_1' }),
    ...overrides,
  };
}

describe('runFounderCostDigest', () => {
  it('sends one digest email with the per-day idempotency key and records the sent marker', async () => {
    const deps = makeDeps();
    const result = await runFounderCostDigest(deps);

    expect(result.emailOutcome).toBe('sent');
    expect(result.digestDate).toBe('2026-08-11');
    expect(result.recipientCount).toBe(1);
    expect(result.totalCostUsd).toBeCloseTo(1.0, 8);
    expect(result.invocationCount).toBe(4);
    expect(result.anomaly).toBe(false);
    expect(result.errorDetail).toBeNull();

    const sendMock = deps.sendEmailFn as ReturnType<typeof vi.fn>;
    expect(sendMock).toHaveBeenCalledTimes(1);
    const [opts] = sendMock.mock.calls[0] as [Record<string, unknown>];
    expect(opts.subject).toBe('Founder cost digest — 2026-08-11 — $1.00');
    expect(opts.idempotencyKey).toBe('founder-cost-digest:2026-08-11');
    expect(opts.to).toEqual([{ address: 'founder@example.com', name: 'Founder' }]);
    expect(opts.tags).toEqual({ category: 'founder-cost-digest', digest_date: '2026-08-11' });

    expect(deps.recordDigestSent).toHaveBeenCalledTimes(1);
  });

  it('skips (no send) when a digest_email_sent marker already exists today', async () => {
    const deps = makeDeps({ wasDigestAlreadySentToday: vi.fn().mockResolvedValue(true) });
    const result = await runFounderCostDigest(deps);
    expect(result.emailOutcome).toBe('skipped_already_sent');
    expect(deps.sendEmailFn).not.toHaveBeenCalled();
    expect(deps.recordDigestSent).not.toHaveBeenCalled();
  });

  it('skips (no send) when no founder recipients resolve', async () => {
    const deps = makeDeps({ fetchFounderRecipients: vi.fn().mockResolvedValue([]) });
    const result = await runFounderCostDigest(deps);
    expect(result.emailOutcome).toBe('skipped_no_recipients');
    expect(result.totalCostUsd).toBeCloseTo(1.0, 8); // digest still computed
    expect(deps.sendEmailFn).not.toHaveBeenCalled();
    expect(mocks.loggerWarn).toHaveBeenCalled();
  });

  it('skips cleanly (log, no throw) when the email substrate is dormant/unconfigured', async () => {
    const deps = makeDeps({
      sendEmailFn: vi.fn().mockResolvedValue({
        ok: false,
        provider: 'resend',
        kind: 'misconfigured',
        reason: 'EMAIL_PROVIDER unset/invalid in production (refusing silent Gmail fallback)',
      }),
    });
    const result = await runFounderCostDigest(deps);
    expect(result.emailOutcome).toBe('skipped_email_unconfigured');
    expect(result.errorDetail).toContain('EMAIL_PROVIDER');
    expect(deps.recordDigestSent).not.toHaveBeenCalled();
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      'cron.daily_health_rollup.cost_digest.skipped_email_unconfigured',
      expect.objectContaining({ digestDate: '2026-08-11' })
    );
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it('reports send_failed (no throw, no sent marker) on a provider send failure', async () => {
    const deps = makeDeps({
      sendEmailFn: vi.fn().mockResolvedValue({
        ok: false,
        provider: 'resend',
        kind: 'send-failed',
        error: new Error('421 service unavailable'),
      }),
    });
    const result = await runFounderCostDigest(deps);
    expect(result.emailOutcome).toBe('send_failed');
    expect(result.errorDetail).toContain('421');
    expect(deps.recordDigestSent).not.toHaveBeenCalled();
    expect(mocks.loggerError).toHaveBeenCalled();
  });

  it('never throws — a DB fetch failure degrades to emailOutcome failed', async () => {
    const deps = makeDeps({
      fetchAggRows: vi.fn().mockRejectedValue(new Error('DB gone away at db@host')),
    });
    const result = await runFounderCostDigest(deps);
    expect(result.emailOutcome).toBe('failed');
    expect(result.errorDetail).not.toContain('@'); // scrubbed for the audit payload
    expect(deps.sendEmailFn).not.toHaveBeenCalled();
  });

  it('still reports sent when only the sent-marker audit write fails (idempotency key covers)', async () => {
    const deps = makeDeps({
      recordDigestSent: vi.fn().mockRejectedValue(new Error('audit table locked')),
    });
    const result = await runFounderCostDigest(deps);
    expect(result.emailOutcome).toBe('sent');
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'cron.daily_health_rollup.cost_digest.sent_audit_write_failed',
      expect.objectContaining({ digestDate: '2026-08-11' })
    );
  });
});

// ---------------------------------------------------------------------------
// R2 — spend-ceiling event counts in the digest
// ---------------------------------------------------------------------------

describe('spend-ceiling events in the digest (R2)', () => {
  it('defaults to 0/0 when ceilingCounts is not supplied', () => {
    const digest = computeFounderCostDigest({
      digestDate: '2026-08-11',
      aggRows: [],
      trailingTotalUsd: 0,
    });
    expect(digest.ceilingHardCount).toBe(0);
    expect(digest.ceilingWarnCount).toBe(0);
  });

  it('carries supplied ceiling counts into the digest struct', () => {
    const digest = computeFounderCostDigest({
      digestDate: '2026-08-11',
      aggRows: [],
      trailingTotalUsd: 0,
      ceilingCounts: { hardCount: 2, warnCount: 5 },
    });
    expect(digest.ceilingHardCount).toBe(2);
    expect(digest.ceilingWarnCount).toBe(5);
  });

  it('renders the quiet line when no ceiling events occurred', () => {
    const digest = computeFounderCostDigest({
      digestDate: '2026-08-11',
      aggRows: [],
      trailingTotalUsd: 0,
    });
    const body = renderFounderCostDigestEmailText(digest);
    expect(body).toContain('Spend-ceiling events');
    expect(body).toContain('every run stayed within its per-invocation ceiling');
  });

  it('renders hard + warn counts when events occurred', () => {
    const digest = computeFounderCostDigest({
      digestDate: '2026-08-11',
      aggRows: [],
      trailingTotalUsd: 0,
      ceilingCounts: { hardCount: 1, warnCount: 3 },
    });
    const body = renderFounderCostDigestEmailText(digest);
    expect(body).toContain('1 hard-stopped run(s), 3 soft warning(s)');
  });

  it('runFounderCostDigest fetches ceiling counts and folds them in', async () => {
    const deps = makeDeps({
      fetchCeilingEventCounts: vi.fn().mockResolvedValue({ hardCount: 4, warnCount: 1 }),
    });
    const result = await runFounderCostDigest(deps);
    expect(result.emailOutcome).toBe('sent');
    expect(deps.fetchCeilingEventCounts).toHaveBeenCalledTimes(1);
    const sendCall = (deps.sendEmailFn as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      text: string;
    };
    expect(sendCall.text).toContain('4 hard-stopped run(s), 1 soft warning(s)');
  });
});
