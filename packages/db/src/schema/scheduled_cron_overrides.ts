/**
 * packages/db/src/schema/scheduled_cron_overrides.ts
 *
 * Runtime overrides for the code-defined crons (SCHEDULED_CRON_JOBS in
 * packages/shared). One row per overridden cron, keyed by its name:
 *
 *   enabled = false      → the scheduler stops ticking it (pause)
 *   schedule / timezone  → replace the code expression / zone (NULL = keep)
 *
 * Crons themselves are still DEFINED in git — a row here can only adjust a
 * cron that already exists in code (the writers validate the name), and
 * deleting the row restores the code default. The scheduler re-reads this
 * table every 60s (apps/scheduler/crons.ts).
 *
 * Written by builders over the builder MCP; every change carries who, when,
 * and why, and is also audited in audit_log.
 */

import { mysqlTable, varchar, boolean, bigint, datetime } from 'drizzle-orm/mysql-core';

/**
 * @TenantScoped platform
 * Portal-wide scheduler config (single-tenant portal) — no tenant filter.
 */
export const scheduledCronOverrides = mysqlTable('scheduled_cron_overrides', {
  cronName: varchar('cron_name', { length: 100 }).primaryKey(),
  enabled: boolean('enabled').notNull().default(true),
  schedule: varchar('schedule', { length: 100 }),
  timezone: varchar('timezone', { length: 64 }),
  reason: varchar('reason', { length: 500 }).notNull(),
  updatedByUserId: bigint('updated_by_user_id', { mode: 'number', unsigned: true }),
  updatedAt: datetime('updated_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
});

export type ScheduledCronOverride = typeof scheduledCronOverrides.$inferSelect;
export type NewScheduledCronOverride = typeof scheduledCronOverrides.$inferInsert;
