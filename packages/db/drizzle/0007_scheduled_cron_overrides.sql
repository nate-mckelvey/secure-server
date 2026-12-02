-- 0007_scheduled_cron_overrides.sql
--
-- Builder MCP C2 — runtime overrides for the code-defined crons: pause /
-- resume (enabled) and reschedule (schedule / timezone; NULL = keep the code
-- value). One row per overridden cron; deleting the row restores the code
-- default. Crons are still DEFINED in git — writers only accept names that
-- exist in SCHEDULED_CRON_JOBS. The scheduler re-reads this table every 60s.
--
-- New table only — no existing table is altered.
-- Idempotent: CREATE TABLE IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS `scheduled_cron_overrides` (
  `cron_name` VARCHAR(100) NOT NULL,
  `enabled` BOOLEAN NOT NULL DEFAULT TRUE,
  `schedule` VARCHAR(100) NULL,
  `timezone` VARCHAR(64) NULL,
  `reason` VARCHAR(500) NOT NULL,
  `updated_by_user_id` BIGINT UNSIGNED NULL,
  `updated_at` DATETIME(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
  PRIMARY KEY (`cron_name`)
);
