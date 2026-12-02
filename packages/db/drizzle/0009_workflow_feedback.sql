-- 0009_workflow_feedback.sql
--
-- Phase D4 — the feedback box on every workflow result + its one review
-- queue. A submission: thumbs up/down and/or comment, optional "suggest an
-- improvement", with context captured automatically (user, role,
-- department, workflow + version, run, page). Nothing here changes a
-- workflow: the initiative owner (or a founder / admin) triages each one to
-- an outcome, and the change itself goes through git.
--
-- New table only — no existing table is altered.
-- Idempotent: CREATE TABLE IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS `workflow_feedback` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `workflow_key` VARCHAR(100) NOT NULL,
  `workflow_version` VARCHAR(20) NULL,
  `run_ref` VARCHAR(100) NULL,
  `rating` VARCHAR(4) NULL,
  `is_suggestion` BOOLEAN NOT NULL DEFAULT FALSE,
  `comment` TEXT NULL,
  `user_id` BIGINT UNSIGNED NOT NULL,
  `user_role` VARCHAR(30) NOT NULL,
  `user_department` VARCHAR(64) NULL,
  `page_path` VARCHAR(255) NULL,
  `status` VARCHAR(10) NOT NULL DEFAULT 'new',
  `triage_outcome` VARCHAR(20) NULL,
  `triage_note` VARCHAR(1000) NULL,
  `triaged_by_user_id` BIGINT UNSIGNED NULL,
  `triaged_at` DATETIME(3) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
  PRIMARY KEY (`id`),
  KEY `workflow_feedback_workflow_status_idx` (`workflow_key`, `status`, `created_at`),
  CONSTRAINT `workflow_feedback_rating_chk` CHECK (`rating` IS NULL OR `rating` IN ('up', 'down')),
  CONSTRAINT `workflow_feedback_status_chk` CHECK (`status` IN ('new', 'triaged')),
  CONSTRAINT `workflow_feedback_triaged_chk` CHECK (
    `status` = 'new' OR (`triage_outcome` IS NOT NULL AND `triaged_by_user_id` IS NOT NULL)
  )
);
