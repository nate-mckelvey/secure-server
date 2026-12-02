/**
 * packages/scheduler-jobs/src/handlers/cron-failure-streak-watchdog.test.ts
 *
 * Unit coverage for the cron failure-streak watchdog: verb classification,
 * streak walking (including the neutral-verb and truncation edges), alert
 * rendering, and the DI'd run across the alert / below-threshold / kill-switch
 * / probe-failure scenarios.
 *
 * The headline case is a REPLAY OF THE REAL INCIDENT: the fixture is the
 * actual audit shape of a nightly data-fetch cron on 2026-08-14 (15
 * consecutive `.failed` rows after two `.completed`), asserting the watchdog
 * would have paged on day 3 instead of day 15.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import type { ScheduledCronJobMeta, SendEmailOptions } from '@client/shared';

const mocks = vi.hoisted(() => ({
  loggerInfo: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock('@client/shared', () => ({
  adminScopedQuery: (_reason: unknown, fn: () => Promise<unknown>) => fn(),
  captureExceptionToSentry: vi.fn(),
  sendEmail: vi.fn(),
  SCHEDULED_CRON_JOBS: [],
  logger: {
    info: (...args: unknown[]) => mocks.loggerInfo(...args),
    warn: (...args: unknown[]) => mocks.loggerWarn(...args),
    error: (...args: unknown[]) => mocks.loggerError(...args),
  },
}));

vi.mock('@client/db', () => ({
  db: {},
  auditLog: { __proxy: 'auditLog' },
  desc: vi.fn(),
  like: vi.fn(),
}));

import {
  classifyCronAuditVerb,
  computeFailureStreak,
  cronAuditPrefixOf,
  isFailureStreakWatchdogEnabled,
  renderFailureStreakAlert,
  resolveFailureStreakAlertRecipient,
  runCronFailureStreakWatchdog,
  FAILURE_STREAK_ALERT_THRESHOLD,
  FAILURE_STREAK_PAGE_THRESHOLD,
  FAILURE_STREAK_PROBE_LIMIT,
  type CronAuditOutcomeRow,
  type FailureStreakFinding,
} from './cron-failure-streak-watchdog';

const PREFIX = 'cron.nightly_data_fetch';

function meta(over: Partial<ScheduledCronJobMeta> = {}): ScheduledCronJobMeta {
  return {
    name: 'nightly-data-fetch',
    schedule: '15 1 * * *',
    timezone: 'America/New_York',
    phase: '2',
    itemRef: 'EX-1',
    auditActionType: `${PREFIX}.completed`,
    triggerNowBlastRadius: 'low',
    description: 'test',
    ...over,
  } as ScheduledCronJobMeta;
}

/** Newest-first rows, one per day going back from `startIso`. */
function rows(
  verbs: readonly string[],
  startIso = '2026-08-14T05:15:00.000Z'
): CronAuditOutcomeRow[] {
  const start = Date.parse(startIso);
  return verbs.map((verb, i) => ({
    actionType: `${PREFIX}.${verb}`,
    createdAt: new Date(start - i * 86_400_000),
  }));
}

/** Typed send mock — the explicit param keeps `send.mock.calls[0][0]` typed. */
const okSend = () =>
  vi.fn(async (_opts: SendEmailOptions) => ({
    ok: true as const,
    provider: 'resend' as const,
    providerMessageId: 'msg_1' as string | null,
  }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('isFailureStreakWatchdogEnabled', () => {
  it('defaults ON and only explicit falsy values disable it', () => {
    expect(isFailureStreakWatchdogEnabled({})).toBe(true);
    expect(isFailureStreakWatchdogEnabled({ ENABLE_CRON_FAILURE_STREAK_WATCHDOG: '1' })).toBe(true);
    for (const v of ['0', 'false', 'no', 'off', 'OFF', ' False ']) {
      expect(isFailureStreakWatchdogEnabled({ ENABLE_CRON_FAILURE_STREAK_WATCHDOG: v })).toBe(
        false
      );
    }
  });
});

describe('cronAuditPrefixOf', () => {
  it('strips the trailing verb', () => {
    expect(cronAuditPrefixOf(meta())).toBe(PREFIX);
  });
  it('returns null when there is no audit contract', () => {
    expect(cronAuditPrefixOf(meta({ auditActionType: null }))).toBeNull();
    expect(cronAuditPrefixOf(meta({ auditActionType: 'nodots' }))).toBeNull();
  });
});

describe('classifyCronAuditVerb', () => {
  it('classifies failure verbs', () => {
    expect(classifyCronAuditVerb(`${PREFIX}.failed`, PREFIX)).toBe('failure');
    expect(classifyCronAuditVerb(`${PREFIX}.failed.auth`, PREFIX)).toBe('failure');
  });

  it('treats completed and completed_with_errors as streak-breaking successes', () => {
    expect(classifyCronAuditVerb(`${PREFIX}.completed`, PREFIX)).toBe('ok');
    expect(classifyCronAuditVerb(`${PREFIX}.completed_with_errors`, PREFIX)).toBe('ok');
  });

  it('treats skipped/disabled and UNKNOWN verbs as neutral', () => {
    expect(classifyCronAuditVerb(`${PREFIX}.disabled`, PREFIX)).toBe('neutral');
    expect(classifyCronAuditVerb(`${PREFIX}.skipped.lock_held`, PREFIX)).toBe('neutral');
    // A verb invented later must never manufacture a false outage.
    expect(classifyCronAuditVerb(`${PREFIX}.some_future_verb`, PREFIX)).toBe('neutral');
  });

  it('ignores rows belonging to a different cron prefix', () => {
    expect(classifyCronAuditVerb('cron.other_job.failed', PREFIX)).toBe('neutral');
  });
});

describe('computeFailureStreak', () => {
  it('counts consecutive failures and stops at the first success', () => {
    const streak = computeFailureStreak(
      rows(['failed', 'failed', 'failed', 'completed', 'failed']),
      PREFIX
    );
    expect(streak.consecutiveFailures).toBe(3);
    expect(streak.lastOkAt?.toISOString()).toBe('2026-08-11T05:15:00.000Z');
    expect(streak.lastFailureAt?.toISOString()).toBe('2026-08-14T05:15:00.000Z');
    expect(streak.streakStartedAt?.toISOString()).toBe('2026-08-12T05:15:00.000Z');
    expect(streak.truncated).toBe(false);
  });

  it('returns zero when the newest run succeeded', () => {
    expect(
      computeFailureStreak(rows(['completed', 'failed', 'failed']), PREFIX).consecutiveFailures
    ).toBe(0);
  });

  it('skips neutral rows without breaking or counting the streak', () => {
    const streak = computeFailureStreak(
      rows(['failed', 'skipped.lock_held', 'failed', 'disabled', 'failed', 'completed']),
      PREFIX
    );
    expect(streak.consecutiveFailures).toBe(3);
  });

  it('flags truncated when the streak fills the probe window with no success', () => {
    const full = rows(Array.from({ length: FAILURE_STREAK_PROBE_LIMIT }, () => 'failed'));
    const streak = computeFailureStreak(full, PREFIX, FAILURE_STREAK_PROBE_LIMIT);
    expect(streak.consecutiveFailures).toBe(FAILURE_STREAK_PROBE_LIMIT);
    expect(streak.truncated).toBe(true);
    expect(streak.lastOkAt).toBeNull();
  });

  it('does NOT flag truncated on a short all-failure history (new cron)', () => {
    expect(
      computeFailureStreak(rows(['failed', 'failed']), PREFIX, FAILURE_STREAK_PROBE_LIMIT).truncated
    ).toBe(false);
  });

  it('handles an empty history', () => {
    const streak = computeFailureStreak([], PREFIX);
    expect(streak.consecutiveFailures).toBe(0);
    expect(streak.streakStartedAt).toBeNull();
  });
});

describe('renderFailureStreakAlert', () => {
  const finding = (over: Partial<FailureStreakFinding> = {}): FailureStreakFinding => ({
    cronName: 'nightly-data-fetch',
    auditPrefix: PREFIX,
    consecutiveFailures: 15,
    streakStartedIso: '2026-07-31T05:15:03.141Z',
    lastFailureIso: '2026-08-14T05:15:02.623Z',
    lastOkIso: '2026-07-30T18:43:59.237Z',
    truncated: false,
    severity: 'outage',
    ...over,
  });

  const NOW = new Date('2026-08-14T10:15:00.000Z');

  it('puts the streak count and OUTAGE in the subject at page severity', () => {
    const { subject } = renderFailureStreakAlert([finding()], NOW);
    expect(subject).toContain('OUTAGE');
    expect(subject).toContain('15');
    expect(subject).toContain('nightly-data-fetch');
  });

  it('uses warning wording below the page threshold', () => {
    const { subject } = renderFailureStreakAlert(
      [finding({ consecutiveFailures: 3, severity: 'warn' })],
      NOW
    );
    expect(subject).not.toContain('OUTAGE');
    expect(subject).toContain('3');
  });

  it('the subject CHANGES as the streak grows — the anti-fatigue property', () => {
    const day3 = renderFailureStreakAlert(
      [finding({ consecutiveFailures: 3, severity: 'warn' })],
      NOW
    ).subject;
    const day15 = renderFailureStreakAlert([finding()], NOW).subject;
    expect(day3).not.toBe(day15);
  });

  it('reports the elapsed days and the last success', () => {
    const { text } = renderFailureStreakAlert([finding()], NOW);
    expect(text).toContain('15 consecutive failures');
    expect(text).toContain('~14 days');
    expect(text).toContain('2026-07-30T18:43:59.237Z');
  });

  it('says so explicitly when there is no success in the window', () => {
    expect(renderFailureStreakAlert([finding({ lastOkIso: null })], NOW).text).toContain(
      'may never have succeeded'
    );
  });

  it('presents a truncated count as a lower bound', () => {
    expect(renderFailureStreakAlert([finding({ truncated: true })], NOW).text).toContain(
      'at least 15'
    );
  });

  // Guard against the bug an earlier copy shipped with: auditPrefix already
  // carries the `cron.` segment, and prepending a second one rendered
  // `cron.cron.<slug>.failed`. This template is already correct — the test
  // exists so the two repos cannot drift back apart. The detail line is a
  // triage instruction, so a wrong action_type sends whoever reads it grepping
  // for a string that does not exist.
  it('names the action_type exactly once, with no doubled cron. prefix', () => {
    const { text } = renderFailureStreakAlert([finding()], NOW);
    expect(text).toContain('newest cron.nightly_data_fetch.failed');
    expect(text).not.toContain('cron.cron.');
  });

  it('summarizes multiple failing crons in one subject', () => {
    const { subject } = renderFailureStreakAlert(
      [finding(), finding({ cronName: 'other-job', consecutiveFailures: 4, severity: 'warn' })],
      NOW
    );
    expect(subject).toContain('2 crons');
  });
});

describe('resolveFailureStreakAlertRecipient', () => {
  it('prefers the dedicated override, falls back to the security address', () => {
    expect(
      resolveFailureStreakAlertRecipient({
        CRON_FAILURE_STREAK_ALERT_EMAIL: 'a@x.com',
        SECURITY_ALERT_TO_EMAIL: 'b@x.com',
      })
    ).toBe('a@x.com');
    expect(resolveFailureStreakAlertRecipient({ SECURITY_ALERT_TO_EMAIL: 'b@x.com' })).toBe(
      'b@x.com'
    );
    expect(resolveFailureStreakAlertRecipient({})).toBeNull();
    expect(resolveFailureStreakAlertRecipient({ SECURITY_ALERT_TO_EMAIL: '   ' })).toBeNull();
  });
});

describe('runCronFailureStreakWatchdog', () => {
  const ENV = { SECURITY_ALERT_TO_EMAIL: 'alerts@example.com' };

  it('alerts, with severity outage, on a long streak', async () => {
    const send = okSend();
    const capture = vi.fn();
    const summary = await runCronFailureStreakWatchdog({
      jobs: [meta()],
      env: ENV,
      now: () => new Date('2026-08-14T10:15:00.000Z'),
      recentOutcomeRows: async () =>
        rows(Array.from({ length: 15 }, () => 'failed').concat(['completed'])),
      send,
      capture,
    });

    expect(summary.outcome).toBe('ran');
    expect(summary.checkedCount).toBe(1);
    expect(summary.findings).toHaveLength(1);
    expect(summary.findings[0]!.consecutiveFailures).toBe(15);
    expect(summary.findings[0]!.severity).toBe('outage');
    expect(send).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].subject).toContain('OUTAGE');
    expect(send.mock.calls[0]![0].to).toBe('alerts@example.com');
  });

  it('would have caught the real incident on day 3, not day 15', async () => {
    const send = okSend();
    const summary = await runCronFailureStreakWatchdog({
      jobs: [meta()],
      env: ENV,
      now: () => new Date('2026-08-02T10:15:00.000Z'),
      recentOutcomeRows: async () =>
        rows(['failed', 'failed', 'failed', 'completed', 'completed'], '2026-08-02T05:15:00.000Z'),
      send,
      capture: vi.fn(),
    });
    expect(summary.findings).toHaveLength(1);
    expect(summary.findings[0]!.consecutiveFailures).toBe(FAILURE_STREAK_ALERT_THRESHOLD);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('stays silent below the threshold', async () => {
    const send = vi.fn();
    const summary = await runCronFailureStreakWatchdog({
      jobs: [meta()],
      env: ENV,
      now: () => new Date(),
      recentOutcomeRows: async () => rows(['failed', 'failed', 'completed']),
      send,
      capture: vi.fn(),
    });
    expect(summary.findings).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('a dormant cron writes no failure rows, so it cannot trip the detector', async () => {
    const summary = await runCronFailureStreakWatchdog({
      jobs: [meta()],
      env: ENV,
      now: () => new Date(),
      // A dormant handler emits only `.disabled` breadcrumbs.
      recentOutcomeRows: async () => rows(Array.from({ length: 20 }, () => 'disabled')),
      send: vi.fn(),
      capture: vi.fn(),
    });
    expect(summary.findings).toHaveLength(0);
  });

  it('skips jobs with no audit contract', async () => {
    const probe = vi.fn();
    const summary = await runCronFailureStreakWatchdog({
      jobs: [meta({ auditActionType: null })],
      env: ENV,
      now: () => new Date(),
      recentOutcomeRows: probe,
      send: vi.fn(),
      capture: vi.fn(),
    });
    expect(summary.checkedCount).toBe(0);
    expect(probe).not.toHaveBeenCalled();
  });

  it('honors the kill switch', async () => {
    const probe = vi.fn();
    const summary = await runCronFailureStreakWatchdog({
      jobs: [meta()],
      env: { ...ENV, ENABLE_CRON_FAILURE_STREAK_WATCHDOG: '0' },
      now: () => new Date(),
      recentOutcomeRows: probe,
      send: vi.fn(),
      capture: vi.fn(),
    });
    expect(summary.outcome).toBe('disabled');
    expect(probe).not.toHaveBeenCalled();
  });

  it('records a per-job probe failure and keeps going', async () => {
    let calls = 0;
    const summary = await runCronFailureStreakWatchdog({
      jobs: [meta({ name: 'a' }), meta({ name: 'b' })],
      env: ENV,
      now: () => new Date(),
      recentOutcomeRows: async () => {
        if (calls++ === 0) throw new Error('db down');
        return rows(['completed']);
      },
      send: vi.fn(),
      capture: vi.fn(),
    });
    expect(summary.checkErrors).toEqual(['a']);
    expect(summary.checkedCount).toBe(2);
    expect(summary.outcome).toBe('ran');
  });

  it('never throws when the alert send blows up', async () => {
    const summary = await runCronFailureStreakWatchdog({
      jobs: [meta()],
      env: ENV,
      now: () => new Date(),
      recentOutcomeRows: async () => rows(Array.from({ length: 8 }, () => 'failed')),
      send: async () => {
        throw new Error('resend exploded');
      },
      capture: vi.fn(),
    });
    expect(summary.outcome).toBe('ran');
    expect(summary.findings).toHaveLength(1);
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'cron_failure_streak_watchdog.alert_send_threw',
      expect.anything()
    );
  });

  it('logs but does not send when no recipient is configured', async () => {
    const send = vi.fn();
    await runCronFailureStreakWatchdog({
      jobs: [meta()],
      env: {},
      now: () => new Date(),
      recentOutcomeRows: async () => rows(Array.from({ length: 5 }, () => 'failed')),
      send,
      capture: vi.fn(),
    });
    expect(send).not.toHaveBeenCalled();
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      'cron_failure_streak_watchdog.alert_no_recipient',
      expect.anything()
    );
  });

  it('crosses into outage severity exactly at the page threshold', async () => {
    const summary = await runCronFailureStreakWatchdog({
      jobs: [meta()],
      env: ENV,
      now: () => new Date(),
      recentOutcomeRows: async () =>
        rows(
          Array.from({ length: FAILURE_STREAK_PAGE_THRESHOLD }, () => 'failed').concat([
            'completed',
          ])
        ),
      send: okSend(),
      capture: vi.fn(),
    });
    expect(summary.findings[0]!.severity).toBe('outage');
  });
});
