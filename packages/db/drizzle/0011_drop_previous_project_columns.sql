-- 0011_drop_previous_project_columns.sql
--
-- R6 Part B (2026-10-29 code review) — remove the enum values and columns an
-- earlier version of this codebase used. The features behind
-- them were removed in R1–R5 and no code reads or writes them:
--
--   users.role                  drop pm / dev / creative / ad_specialist
--   user_credentials            hash_scheme → bcrypt only (legacy_md5 path
--                               removed in R5); drop upgraded_at
--   chat_sessions               session_type → signed_in only (anonymous,
--                               admin_helper, client_onboarding surfaces
--                               removed in R1); drop converted_at and its
--                               index (chat-claim flow, R1)
--   clients                     drop stripe_customer_id (and its unique
--                               index), last_digest_sent_at,
--                               digest_subscription_status,
--                               digest_recipient_email
--
-- Narrowing an enum while a row still holds a removed value either fails
-- (strict sql_mode) or silently blanks that row (non-strict). The first block
-- refuses to run if any such row exists: it executes a SELECT against a table
-- that does not exist, so the deploy stops with an error naming the guard.
-- Production row counts are also checked, and a Cloudways backup taken,
-- before this migration is merged (a dropped column is only recoverable from
-- a backup).
--
-- Idempotent: re-running a MODIFY to the same definition is a no-op, and each
-- DROP COLUMN is guarded on information_schema. MySQL drops an index together
-- with the last column it covers, so chat_sessions_converted_at_idx and
-- clients_stripe_customer_id_uq go with their columns.

SET @r6b_blocking_rows := (
	(SELECT COUNT(*) FROM `users` WHERE `role` IN ('pm', 'dev', 'creative', 'ad_specialist'))
	+ (SELECT COUNT(*) FROM `user_credentials` WHERE `hash_scheme` <> 'bcrypt')
	+ (SELECT COUNT(*) FROM `chat_sessions` WHERE `session_type` <> 'signed_in')
);
--> statement-breakpoint
SET @r6b_guard := IF(
	@r6b_blocking_rows = 0,
	'SELECT 1',
	'SELECT 1 FROM `r6b_abort__rows_hold_removed_enum_values`'
);
--> statement-breakpoint
PREPARE r6b_guard_stmt FROM @r6b_guard;
--> statement-breakpoint
EXECUTE r6b_guard_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE r6b_guard_stmt;
--> statement-breakpoint
ALTER TABLE `users` MODIFY COLUMN `role` enum('founder','client_user','operator','admin','builder') NOT NULL DEFAULT 'client_user';
--> statement-breakpoint
ALTER TABLE `user_credentials` MODIFY COLUMN `hash_scheme` enum('bcrypt') NOT NULL;
--> statement-breakpoint
ALTER TABLE `chat_sessions` MODIFY COLUMN `session_type` enum('signed_in') NOT NULL DEFAULT 'signed_in';
--> statement-breakpoint
SET @r6b_uc_col := (
	SELECT COUNT(*) FROM information_schema.COLUMNS
	WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user_credentials'
		AND COLUMN_NAME = 'upgraded_at'
);
--> statement-breakpoint
SET @r6b_uc_ddl := IF(
	@r6b_uc_col > 0,
	'ALTER TABLE `user_credentials` DROP COLUMN `upgraded_at`',
	'SELECT 1'
);
--> statement-breakpoint
PREPARE r6b_uc_stmt FROM @r6b_uc_ddl;
--> statement-breakpoint
EXECUTE r6b_uc_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE r6b_uc_stmt;
--> statement-breakpoint
SET @r6b_cs_col := (
	SELECT COUNT(*) FROM information_schema.COLUMNS
	WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'chat_sessions'
		AND COLUMN_NAME = 'converted_at'
);
--> statement-breakpoint
SET @r6b_cs_ddl := IF(
	@r6b_cs_col > 0,
	'ALTER TABLE `chat_sessions` DROP COLUMN `converted_at`',
	'SELECT 1'
);
--> statement-breakpoint
PREPARE r6b_cs_stmt FROM @r6b_cs_ddl;
--> statement-breakpoint
EXECUTE r6b_cs_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE r6b_cs_stmt;
--> statement-breakpoint
SET @r6b_cl_col := (
	SELECT COUNT(*) FROM information_schema.COLUMNS
	WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'clients'
		AND COLUMN_NAME = 'stripe_customer_id'
);
--> statement-breakpoint
SET @r6b_cl_ddl := IF(
	@r6b_cl_col > 0,
	'ALTER TABLE `clients` DROP COLUMN `stripe_customer_id`, DROP COLUMN `last_digest_sent_at`, DROP COLUMN `digest_subscription_status`, DROP COLUMN `digest_recipient_email`',
	'SELECT 1'
);
--> statement-breakpoint
PREPARE r6b_cl_stmt FROM @r6b_cl_ddl;
--> statement-breakpoint
EXECUTE r6b_cl_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE r6b_cl_stmt;
