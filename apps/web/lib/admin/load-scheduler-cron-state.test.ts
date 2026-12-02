/**
 * apps/web/lib/admin/load-scheduler-cron-state.test.ts
 *
 * S133 — Unit tests for the pure exports of load-scheduler-cron-state. The
 * full DB-backed integration coverage lives at
 * `apps/web/app/admin/scheduler-crons/page.integration.test.ts`.
 */

import { describe, expect, it } from 'vitest';

import type { ScheduledCronJobMeta } from '@client/shared';

import {
  PAYLOAD_DISPLAY_TRUNCATE_CHARS,
  auditActionTypePrefixOf,
  buildPayloadPreview,
  classifyHealth,
  deriveOutcomeFromActionType,
  nextTickFromCron,
  periodMsFromCron,
  type SchedulerCronAuditEntry,
} from './load-scheduler-cron-state';

const TZ = 'America/New_York';

function makeMeta(overrides: Partial<ScheduledCronJobMeta> = {}): ScheduledCronJobMeta {
  return {
    name: 'reengagement-sweep',
    schedule: '30 6 * * *',
    timezone: TZ,
    phase: '2',
    itemRef: 'P2-114',
    auditActionType: 'cron.reengagement_sweep.completed',
    triggerNowBlastRadius: 'high',
    description: 'test',
    ...overrides,
  };
}

describe('nextTickFromCron', () => {
  it('computes a valid next firing time for a daily expression', () => {
    const now = new Date('2026-05-21T14:06:00Z');
    const next = nextTickFromCron({ expression: '30 6 * * *', timezone: TZ, now });
    expect(next).not.toBeNull();
    // 06:30 ET (= 10:30 UTC in May DST) the next day after a 14:06 UTC start.
    expect(next!.toISOString()).toBe('2026-05-22T10:30:00.000Z');
  });

  it('returns null on a malformed expression', () => {
    const out = nextTickFromCron({
      expression: 'not a cron',
      timezone: TZ,
      now: new Date(),
    });
    expect(out).toBeNull();
  });

  it('handles step expressions like every-4-hours', () => {
    const now = new Date('2026-05-21T14:06:00Z');
    const next = nextTickFromCron({ expression: '0 */4 * * *', timezone: TZ, now });
    expect(next).not.toBeNull();
    expect(next!.getUTCMinutes()).toBe(0);
  });
});

describe('periodMsFromCron', () => {
  it('returns ~24h for a daily expression', () => {
    const now = new Date('2026-05-21T14:06:00Z');
    const periodMs = periodMsFromCron({ expression: '30 6 * * *', timezone: TZ, now });
    expect(periodMs).not.toBeNull();
    // ~24h ± 1h DST flex. May → June is solidly inside DST so 24h exact.
    expect(periodMs!).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(periodMs!).toBeLessThan(25 * 60 * 60 * 1000);
  });

  it('returns ~7d for a weekly expression', () => {
    const now = new Date('2026-05-21T14:06:00Z');
    const periodMs = periodMsFromCron({ expression: '0 2 * * 0', timezone: TZ, now });
    expect(periodMs).not.toBeNull();
    expect(periodMs!).toBeGreaterThan(6.9 * 24 * 60 * 60 * 1000);
    expect(periodMs!).toBeLessThan(7.1 * 24 * 60 * 60 * 1000);
  });

  it('returns null on a malformed expression', () => {
    expect(periodMsFromCron({ expression: 'garbage', timezone: TZ, now: new Date() })).toBeNull();
  });
});

describe('auditActionTypePrefixOf', () => {
  it('strips the trailing verb segment', () => {
    expect(auditActionTypePrefixOf(makeMeta())).toBe('cron.reengagement_sweep');
  });

  it('returns null when auditActionType is null', () => {
    expect(auditActionTypePrefixOf(makeMeta({ auditActionType: null }))).toBeNull();
  });

  it('returns null when there is no dot in the action type', () => {
    expect(auditActionTypePrefixOf(makeMeta({ auditActionType: 'malformed' }))).toBeNull();
  });
});

describe('deriveOutcomeFromActionType', () => {
  it('maps .completed to ok', () => {
    expect(deriveOutcomeFromActionType('cron.reengagement_sweep.completed')).toBe('ok');
  });

  it('maps .failed to failed', () => {
    expect(deriveOutcomeFromActionType('cron.reengagement_sweep.failed')).toBe('failed');
  });

  it('returns unknown for unrecognized suffixes', () => {
    expect(deriveOutcomeFromActionType('cron.reengagement_sweep.skipped')).toBe('unknown');
  });

  it('returns unknown for action_types with no dot', () => {
    expect(deriveOutcomeFromActionType('something')).toBe('unknown');
  });
});

describe('buildPayloadPreview', () => {
  it('returns empty string for null or undefined', () => {
    expect(buildPayloadPreview(null)).toBe('');
    expect(buildPayloadPreview(undefined)).toBe('');
  });

  it('serializes objects and returns them verbatim when under the cap', () => {
    const out = buildPayloadPreview({ enqueued: 0, scannedRows: 100 });
    expect(out).toBe('{"enqueued":0,"scannedRows":100}');
  });

  it('passes through strings verbatim when under the cap', () => {
    expect(buildPayloadPreview('{"enqueued":0}')).toBe('{"enqueued":0}');
  });

  it('truncates serialized payloads over the cap + appends the marker', () => {
    const big = { huge: 'X'.repeat(PAYLOAD_DISPLAY_TRUNCATE_CHARS + 100) };
    const out = buildPayloadPreview(big);
    expect(out.endsWith('… (truncated)')).toBe(true);
    expect(out.length).toBeLessThanOrEqual(PAYLOAD_DISPLAY_TRUNCATE_CHARS + '… (truncated)'.length);
  });
});

describe('classifyHealth', () => {
  const now = new Date('2026-05-21T14:06:00Z');
  const okEntry: SchedulerCronAuditEntry = {
    id: 1,
    actionType: 'cron.reengagement_sweep.completed',
    createdAt: new Date('2026-05-21T10:30:00Z'), // ~4h ago vs 24h period → ok
    outcome: 'ok',
    payloadPreview: '{"enqueued":0}',
  };
  const failedEntry: SchedulerCronAuditEntry = {
    ...okEntry,
    actionType: 'cron.reengagement_sweep.failed',
    outcome: 'failed',
  };
  const staleEntry: SchedulerCronAuditEntry = {
    ...okEntry,
    createdAt: new Date('2026-05-18T10:30:00Z'), // ~3d ago vs 24h period → stale (> 2x)
  };
  const oneDayMs = 24 * 60 * 60 * 1000;

  it('returns no_audit_wired when audit kind is no_audit_log_wired', () => {
    expect(
      classifyHealth({
        audit: { kind: 'no_audit_log_wired' },
        expectedPeriodMs: oneDayMs,
        now,
      })
    ).toBe('no_audit_wired');
  });

  it('returns unreachable when audit kind is unreachable', () => {
    expect(
      classifyHealth({
        audit: { kind: 'unreachable', error: 'timed out' },
        expectedPeriodMs: oneDayMs,
        now,
      })
    ).toBe('unreachable');
  });

  it('returns never_run when audit kind is never_run', () => {
    expect(
      classifyHealth({
        audit: { kind: 'never_run', lastReadAt: now },
        expectedPeriodMs: oneDayMs,
        now,
      })
    ).toBe('never_run');
  });

  it('returns failed when the last row outcome is failed', () => {
    expect(
      classifyHealth({
        audit: {
          kind: 'has_history',
          lastReadAt: now,
          lastRow: failedEntry,
          miniFeed: [failedEntry],
        },
        expectedPeriodMs: oneDayMs,
        now,
      })
    ).toBe('failed');
  });

  it('returns stale when lastRun is older than 2x period', () => {
    expect(
      classifyHealth({
        audit: {
          kind: 'has_history',
          lastReadAt: now,
          lastRow: staleEntry,
          miniFeed: [staleEntry],
        },
        expectedPeriodMs: oneDayMs,
        now,
      })
    ).toBe('stale');
  });

  it('returns ok when lastRun is fresh + outcome is ok', () => {
    expect(
      classifyHealth({
        audit: {
          kind: 'has_history',
          lastReadAt: now,
          lastRow: okEntry,
          miniFeed: [okEntry],
        },
        expectedPeriodMs: oneDayMs,
        now,
      })
    ).toBe('ok');
  });

  it('returns ok (not stale) when expectedPeriodMs is null', () => {
    expect(
      classifyHealth({
        audit: {
          kind: 'has_history',
          lastReadAt: now,
          lastRow: staleEntry,
          miniFeed: [staleEntry],
        },
        expectedPeriodMs: null,
        now,
      })
    ).toBe('ok');
  });
});
