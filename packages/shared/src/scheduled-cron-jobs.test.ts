/**
 * packages/shared/src/scheduled-cron-jobs.test.ts
 *
 * Registry invariants for the scheduler-cron metadata. The scheduler
 * (apps/scheduler/crons.ts) registers exactly what this registry declares,
 * so these tests are the compile-adjacent guardrail that keeps the registry
 * ↔ dispatch-map lockstep honest.
 */

import { describe, it, expect } from 'vitest';

import {
  SCHEDULED_CRON_JOBS,
  findScheduledCronJob,
  type CronTriggerNowBlastRadius,
} from './scheduled-cron-jobs';

const VALID_BLAST: CronTriggerNowBlastRadius[] = ['none', 'low', 'high'];

/**
 * The crons this portal inherits from the client-portal-template chassis.
 * Client-specific crons are counted separately so a chassis pull that drops
 * one still trips the guard.
 */
const CHASSIS_CRON_NAMES = [
  'daily-health-rollup',
  'cleanup-tokens',
  'daily-audit-log-redaction',
  'config-drift-check',
];

/** Client-specific crons — none in the example install. */
const CLIENT_CRON_NAMES: string[] = [];

describe('SCHEDULED_CRON_JOBS registry', () => {
  it('has exactly 4 chassis entries', () => {
    const names = new Set(SCHEDULED_CRON_JOBS.map((j) => j.name));
    for (const name of CHASSIS_CRON_NAMES) {
      expect(names.has(name), `chassis cron ${name}`).toBe(true);
    }
    expect(CHASSIS_CRON_NAMES.length).toBe(4);
  });

  it('declares only known chassis + client crons', () => {
    const known = new Set([...CHASSIS_CRON_NAMES, ...CLIENT_CRON_NAMES]);
    for (const job of SCHEDULED_CRON_JOBS) {
      expect(known.has(job.name), `unregistered cron ${job.name}`).toBe(true);
    }
    expect(SCHEDULED_CRON_JOBS.length).toBe(known.size);
  });

  it('names are unique', () => {
    const names = SCHEDULED_CRON_JOBS.map((j) => j.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('every entry has a 5-field cron expression', () => {
    for (const job of SCHEDULED_CRON_JOBS) {
      expect(job.schedule.trim().split(/\s+/).length, `schedule for ${job.name}`).toBe(5);
    }
  });

  it('every entry pins timezone America/New_York', () => {
    for (const job of SCHEDULED_CRON_JOBS) {
      expect(job.timezone, `timezone for ${job.name}`).toBe('America/New_York');
    }
  });

  it('every entry has a valid blast-radius classification', () => {
    for (const job of SCHEDULED_CRON_JOBS) {
      expect(VALID_BLAST, `blast radius for ${job.name}`).toContain(job.triggerNowBlastRadius);
    }
  });

  it('every entry has a non-trivial description', () => {
    for (const job of SCHEDULED_CRON_JOBS) {
      expect((job.description ?? '').length, `description for ${job.name}`).toBeGreaterThan(20);
    }
  });

  it('auditActionType, when set, follows the cron.<verb>.completed convention', () => {
    for (const job of SCHEDULED_CRON_JOBS) {
      if (job.auditActionType === null) continue;
      expect(job.auditActionType, `auditActionType for ${job.name}`).toMatch(
        /^cron\.[a-z0-9_]+\.completed$/
      );
    }
  });
});

describe('chassis entries', () => {
  it('daily-health-rollup — 06:15 ET daily, blast high (R7 founder cost digest email)', () => {
    const entry = findScheduledCronJob('daily-health-rollup');
    expect(entry).not.toBeNull();
    expect(entry?.schedule).toBe('15 6 * * *');
    expect(entry?.triggerNowBlastRadius).toBe('high');
    expect(entry?.auditActionType).toBe('cron.daily_health_rollup.completed');
  });

  it('cleanup-tokens — 02:30 ET daily, blast low (BullMQ enqueue only)', () => {
    const entry = findScheduledCronJob('cleanup-tokens');
    expect(entry).not.toBeNull();
    expect(entry?.schedule).toBe('30 2 * * *');
    expect(entry?.triggerNowBlastRadius).toBe('low');
    expect(entry?.auditActionType).toBe('cron.cleanup_tokens.completed');
  });

  it('daily-audit-log-redaction — 04:00 ET daily, blast low (DB UPDATEs only)', () => {
    const entry = findScheduledCronJob('daily-audit-log-redaction');
    expect(entry).not.toBeNull();
    expect(entry?.schedule).toBe('0 4 * * *');
    expect(entry?.triggerNowBlastRadius).toBe('low');
    expect(entry?.auditActionType).toBe('cron.daily_audit_log_redaction.completed');
  });

  it('config-drift-check — Mon 08:00 ET weekly, blast low (internal alert email only)', () => {
    const entry = findScheduledCronJob('config-drift-check');
    expect(entry).not.toBeNull();
    expect(entry?.schedule).toBe('0 8 * * 1');
    expect(entry?.triggerNowBlastRadius).toBe('low');
    expect(entry?.auditActionType).toBe('cron.config_drift_check.completed');
    // The dormancy contract is load-bearing enough to pin in the description.
    expect(entry?.description).toContain('ENABLE_CONFIG_DRIFT_CHECK');
  });

  it('findScheduledCronJob returns null for unknown names', () => {
    expect(findScheduledCronJob('no-such-cron')).toBeNull();
  });
});
