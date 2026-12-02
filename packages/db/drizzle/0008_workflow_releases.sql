-- 0008_workflow_releases.sql
--
-- Phase D3 — signed-off promotions of git-authored workflow packages.
-- manifest.stage (git, CI release gate) = what a workflow is READY for; a
-- row here = a second person signed it off to go LIVE at that stage. The
-- request rides the pending_actions two-person queue (pending_action_id);
-- approval writes the row with the passing test report captured at
-- proposal time. Live stage = newest non-revoked row per workflow; a
-- demotion sets revoked_at (rows are never deleted).
--
-- New table only — no existing table is altered.
-- Idempotent: CREATE TABLE IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS `workflow_releases` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `workflow_key` VARCHAR(100) NOT NULL,
  `stage` VARCHAR(20) NOT NULL,
  `version` VARCHAR(20) NOT NULL,
  `test_report_json` JSON NOT NULL,
  `reason` VARCHAR(500) NOT NULL,
  `proposed_by_user_id` BIGINT UNSIGNED NOT NULL,
  `approved_by_user_id` BIGINT UNSIGNED NOT NULL,
  `pending_action_id` BIGINT UNSIGNED NOT NULL,
  `approved_at` DATETIME(3) NOT NULL,
  `revoked_at` DATETIME(3) NULL,
  `revoked_by_user_id` BIGINT UNSIGNED NULL,
  `revoke_reason` VARCHAR(500) NULL,
  PRIMARY KEY (`id`),
  KEY `workflow_releases_key_approved_idx` (`workflow_key`, `approved_at`),
  CONSTRAINT `workflow_releases_approver_ne_proposer_chk`
    CHECK (`approved_by_user_id` <> `proposed_by_user_id`)
);
