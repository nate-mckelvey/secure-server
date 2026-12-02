-- 0003_pending_actions_checks.sql
--
-- R3 (promise-audit Wave 3) — CHECK constraints so `pending_actions` enforces the
-- two-person approval lifecycle it models (per rebuild-plan-v5 §23.6).
-- Ported from the upstream project. Until R3 the table had NO readers or
-- writers — these constraints make the SCHEMA claim true; R3 wires the
-- /admin/approvals queue + the proposeRevision producer through it.
--
-- Three constraints:
--
--   1. pending_actions_proposer_ne_approver_chk
--      The approver may never be the proposer. NULL approver passes
--      (pending rows have no approver yet; a self-cancel leaves it NULL).
--
--   2. pending_actions_decided_reason_chk
--      A decided row (approved / rejected / cancelled / executed) must
--      carry a non-empty decision_reason. Not a plain NOT NULL — the
--      reason legitimately doesn't exist while pending. `executed` is
--      included beyond the P7 spec's three states: the lifecycle only
--      reaches executed THROUGH approved, so a direct-to-executed insert
--      with no reason would bypass the constraint's intent.
--
--   3. pending_actions_decided_approver_chk
--      approved / rejected / executed rows must RECORD an approver —
--      without this, constraint 1 is vacuously satisfiable by leaving
--      approver_user_id NULL on an approved row. `cancelled` is exempt:
--      a proposer withdrawing their own proposal leaves approver NULL
--      (setting it to themselves would trip constraint 1).
--
-- MySQL 8.4 enforces CHECK on INSERT/UPDATE (8.0.16+). Prod is 8.4; the
-- pre-8.0.16 caveat noted at 0021 no longer applies.
--
-- Idempotency: __drizzle_migrations bookkeeping prevents duplicate apply
-- for clean runs. This migration ALSO guards at SQL level via the
-- information_schema TABLE_CONSTRAINTS existence check + prepared-
-- statement dispatch (the S72 hotfix2 pattern, 0023/0026 shape). Safe to
-- re-apply regardless of whether the constraints already exist. The table
-- is empty in every environment (no writers), so ADD CONSTRAINT cannot
-- fail on existing rows.
--
-- See also:
--   packages/db/src/schema/pending_actions.ts (column-level comments)
--   packages/db/src/pending-actions-constraints.integration.test.ts

SET @pa_ne_chk_exists := (
	SELECT COUNT(*)
	FROM information_schema.TABLE_CONSTRAINTS
	WHERE CONSTRAINT_SCHEMA = DATABASE()
		AND TABLE_NAME = 'pending_actions'
		AND CONSTRAINT_TYPE = 'CHECK'
		AND CONSTRAINT_NAME = 'pending_actions_proposer_ne_approver_chk'
);
--> statement-breakpoint
SET @pa_ne_ddl := IF(
	@pa_ne_chk_exists = 0,
	'ALTER TABLE `pending_actions` ADD CONSTRAINT `pending_actions_proposer_ne_approver_chk` CHECK (`approver_user_id` IS NULL OR `approver_user_id` <> `proposer_user_id`)',
	'SELECT 1'
);
--> statement-breakpoint
PREPARE pa_ne_stmt FROM @pa_ne_ddl;
--> statement-breakpoint
EXECUTE pa_ne_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE pa_ne_stmt;
--> statement-breakpoint
SET @pa_reason_chk_exists := (
	SELECT COUNT(*)
	FROM information_schema.TABLE_CONSTRAINTS
	WHERE CONSTRAINT_SCHEMA = DATABASE()
		AND TABLE_NAME = 'pending_actions'
		AND CONSTRAINT_TYPE = 'CHECK'
		AND CONSTRAINT_NAME = 'pending_actions_decided_reason_chk'
);
--> statement-breakpoint
SET @pa_reason_ddl := IF(
	@pa_reason_chk_exists = 0,
	'ALTER TABLE `pending_actions` ADD CONSTRAINT `pending_actions_decided_reason_chk` CHECK (`status` NOT IN (''approved'',''rejected'',''cancelled'',''executed'') OR (`decision_reason` IS NOT NULL AND TRIM(`decision_reason`) <> ''''))',
	'SELECT 1'
);
--> statement-breakpoint
PREPARE pa_reason_stmt FROM @pa_reason_ddl;
--> statement-breakpoint
EXECUTE pa_reason_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE pa_reason_stmt;
--> statement-breakpoint
SET @pa_approver_chk_exists := (
	SELECT COUNT(*)
	FROM information_schema.TABLE_CONSTRAINTS
	WHERE CONSTRAINT_SCHEMA = DATABASE()
		AND TABLE_NAME = 'pending_actions'
		AND CONSTRAINT_TYPE = 'CHECK'
		AND CONSTRAINT_NAME = 'pending_actions_decided_approver_chk'
);
--> statement-breakpoint
SET @pa_approver_ddl := IF(
	@pa_approver_chk_exists = 0,
	'ALTER TABLE `pending_actions` ADD CONSTRAINT `pending_actions_decided_approver_chk` CHECK (`status` NOT IN (''approved'',''rejected'',''executed'') OR `approver_user_id` IS NOT NULL)',
	'SELECT 1'
);
--> statement-breakpoint
PREPARE pa_approver_stmt FROM @pa_approver_ddl;
--> statement-breakpoint
EXECUTE pa_approver_stmt;
--> statement-breakpoint
DEALLOCATE PREPARE pa_approver_stmt;
