/**
 * packages/shared/src/cron-overrides.ts
 *
 * Merge the code-defined crons (SCHEDULED_CRON_JOBS) with their runtime
 * overrides (scheduled_cron_overrides) into the EFFECTIVE schedule the
 * scheduler registers and the admin / MCP surfaces display. Pure.
 *
 * An override for a name that is not in code is ignored — crons are defined
 * in git; an override can only adjust one that exists.
 */

import type { ScheduledCronJobMeta } from './scheduled-cron-jobs';

export interface CronOverrideInput {
  cronName: string;
  enabled: boolean;
  schedule: string | null;
  timezone: string | null;
  reason: string;
  updatedByUserId: number | null;
  updatedAt: Date;
}

export interface EffectiveCron {
  /** The code meta with schedule / timezone replaced by any override. */
  meta: ScheduledCronJobMeta;
  enabled: boolean;
  /** The code-defined values, for display next to an override. */
  codeSchedule: string;
  codeTimezone: string;
  override: CronOverrideInput | null;
}

export function resolveEffectiveCrons(
  jobs: readonly ScheduledCronJobMeta[],
  overrides: readonly CronOverrideInput[]
): EffectiveCron[] {
  const byName = new Map(overrides.map((o) => [o.cronName, o]));
  return jobs.map((meta) => {
    const override = byName.get(meta.name) ?? null;
    return {
      meta: {
        ...meta,
        schedule: override?.schedule ?? meta.schedule,
        timezone: override?.timezone ?? meta.timezone,
      },
      enabled: override ? override.enabled : true,
      codeSchedule: meta.schedule,
      codeTimezone: meta.timezone,
      override,
    };
  });
}

export interface CronRegistration {
  schedule: string;
  timezone: string;
}

export interface CronRegistrationPlan {
  /** Not registered now, should be. */
  start: string[];
  /** Registered now, should not be (paused, or gone). */
  stop: string[];
  /** Registered with a different schedule / timezone. */
  restart: string[];
}

/**
 * Diff what the scheduler has registered against what should be registered.
 * Pure — apps/scheduler applies the plan with node-cron.
 */
export function planCronRegistrations(
  current: ReadonlyMap<string, CronRegistration>,
  desired: readonly EffectiveCron[]
): CronRegistrationPlan {
  const plan: CronRegistrationPlan = { start: [], stop: [], restart: [] };
  const wanted = new Map(
    desired
      .filter((c) => c.enabled)
      .map((c) => [c.meta.name, { schedule: c.meta.schedule, timezone: c.meta.timezone }])
  );
  for (const [name, reg] of wanted) {
    const now = current.get(name);
    if (!now) plan.start.push(name);
    else if (now.schedule !== reg.schedule || now.timezone !== reg.timezone)
      plan.restart.push(name);
  }
  for (const name of current.keys()) {
    if (!wanted.has(name)) plan.stop.push(name);
  }
  return plan;
}
