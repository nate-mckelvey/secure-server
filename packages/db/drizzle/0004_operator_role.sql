-- 0004_operator_role.sql
--
-- Add the 'operator' (staff) role to users.role. Operators are members:
-- they see only the workflows released to their department
-- (apps/web/lib/access-model.ts).
--
-- 'operator' is appended at the END of the enum: MySQL stores enum values
-- by ordinal, so an append is a metadata-only ALTER that never remaps
-- existing rows. NOT NULL DEFAULT 'client_user' is restated verbatim —
-- MODIFY COLUMN replaces the full column definition.
--
-- Idempotency: re-applying MODIFY COLUMN with an identical definition is a
-- no-op; safe regardless of __drizzle_migrations bookkeeping.

ALTER TABLE `users` MODIFY COLUMN `role` enum('founder','pm','dev','creative','ad_specialist','client_user','operator') NOT NULL DEFAULT 'client_user';
