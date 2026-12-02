-- DevJock billing ledger — real token/cost capture on agent_invocations.
-- Widen cost_usd to 8 decimals (ledger cost is an 8-decimal string; per-chat
-- costs on cheap models truncated to zero at scale 4), and record the DevJock
-- chat id + the source of the figures on every invocation row.
ALTER TABLE `agent_invocations` MODIFY COLUMN `cost_usd` decimal(12,8) NOT NULL DEFAULT '0.00000000';
--> statement-breakpoint
ALTER TABLE `agent_invocations` ADD COLUMN `devjock_chat_id` varchar(64);
--> statement-breakpoint
ALTER TABLE `agent_invocations` ADD COLUMN `usage_source` varchar(20);
--> statement-breakpoint
CREATE INDEX `agent_invocations_devjock_chat_idx` ON `agent_invocations` (`devjock_chat_id`);
