import { describe, expect, it } from 'vitest';

import {
  planCronRegistrations,
  resolveEffectiveCrons,
  type CronOverrideInput,
  type CronRegistration,
} from './cron-overrides';
import type { ScheduledCronJobMeta } from './scheduled-cron-jobs';

function job(name: string, schedule = '0 6 * * *'): ScheduledCronJobMeta {
  return { name, schedule, timezone: 'America/New_York' } as ScheduledCronJobMeta;
}

function override(cronName: string, over: Partial<CronOverrideInput> = {}): CronOverrideInput {
  return {
    cronName,
    enabled: true,
    schedule: null,
    timezone: null,
    reason: 'test',
    updatedByUserId: 1,
    updatedAt: new Date('2026-10-28T00:00:00Z'),
    ...over,
  };
}

describe('resolveEffectiveCrons', () => {
  it('uses the code values when there is no override', () => {
    const [c] = resolveEffectiveCrons([job('a')], []);
    expect(c).toMatchObject({ enabled: true, override: null, meta: { schedule: '0 6 * * *' } });
  });

  it('applies a schedule / timezone override and keeps the code values for display', () => {
    const [c] = resolveEffectiveCrons(
      [job('a')],
      [override('a', { schedule: '30 7 * * 1-5', timezone: 'UTC' })]
    );
    expect(c!.meta.schedule).toBe('30 7 * * 1-5');
    expect(c!.meta.timezone).toBe('UTC');
    expect(c!.codeSchedule).toBe('0 6 * * *');
  });

  it('a paused override disables the cron but keeps its schedule', () => {
    const [c] = resolveEffectiveCrons([job('a')], [override('a', { enabled: false })]);
    expect(c!.enabled).toBe(false);
    expect(c!.meta.schedule).toBe('0 6 * * *');
  });

  it('ignores overrides for crons that are not defined in code', () => {
    const out = resolveEffectiveCrons([job('a')], [override('ghost', { schedule: '* * * * *' })]);
    expect(out.map((c) => c.meta.name)).toEqual(['a']);
  });
});

describe('planCronRegistrations', () => {
  const reg = (schedule: string): CronRegistration => ({ schedule, timezone: 'America/New_York' });

  it('starts everything on an empty scheduler', () => {
    const plan = planCronRegistrations(new Map(), resolveEffectiveCrons([job('a'), job('b')], []));
    expect(plan).toEqual({ start: ['a', 'b'], stop: [], restart: [] });
  });

  it('is a no-op when nothing changed', () => {
    const plan = planCronRegistrations(
      new Map([['a', reg('0 6 * * *')]]),
      resolveEffectiveCrons([job('a')], [])
    );
    expect(plan).toEqual({ start: [], stop: [], restart: [] });
  });

  it('stops a paused cron and restarts a rescheduled one', () => {
    const plan = planCronRegistrations(
      new Map([
        ['a', reg('0 6 * * *')],
        ['b', reg('0 6 * * *')],
      ]),
      resolveEffectiveCrons(
        [job('a'), job('b')],
        [override('a', { enabled: false }), override('b', { schedule: '15 6 * * *' })]
      )
    );
    expect(plan).toEqual({ start: [], stop: ['a'], restart: ['b'] });
  });

  it('starts a resumed cron', () => {
    const plan = planCronRegistrations(
      new Map(),
      resolveEffectiveCrons([job('a')], [override('a')])
    );
    expect(plan.start).toEqual(['a']);
  });
});
