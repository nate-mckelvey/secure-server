/**
 * packages/db/src/cron-overrides.ts
 *
 * Read / write helpers for scheduled_cron_overrides. Callers own validation
 * (the name must exist in SCHEDULED_CRON_JOBS; schedules must parse) and
 * auditing; these helpers only persist.
 */

import { eq } from 'drizzle-orm';

import { db, scheduledCronOverrides, type ScheduledCronOverride } from './index';

export async function listCronOverrides(): Promise<ScheduledCronOverride[]> {
  return db.select().from(scheduledCronOverrides);
}

export async function upsertCronOverride(row: {
  cronName: string;
  enabled: boolean;
  schedule: string | null;
  timezone: string | null;
  reason: string;
  updatedByUserId: number;
  now: Date;
}): Promise<void> {
  const values = {
    enabled: row.enabled,
    schedule: row.schedule,
    timezone: row.timezone,
    reason: row.reason,
    updatedByUserId: row.updatedByUserId,
    updatedAt: row.now,
  };
  await db
    .insert(scheduledCronOverrides)
    .values({ cronName: row.cronName, ...values })
    .onDuplicateKeyUpdate({ set: values });
}

/** Remove an override (restores the code default). Returns whether one existed. */
export async function deleteCronOverride(cronName: string): Promise<boolean> {
  const result = (await db
    .delete(scheduledCronOverrides)
    .where(eq(scheduledCronOverrides.cronName, cronName))) as unknown as [
    { affectedRows?: number },
    unknown,
  ];
  return (result[0]?.affectedRows ?? 0) > 0;
}
