CREATE TABLE `user_types` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`type_key` varchar(64) NOT NULL,
	`label` varchar(100) NOT NULL,
	`description` varchar(500),
	`devjock_agent_id` int unsigned,
	`active` boolean NOT NULL DEFAULT true,
	`created_at` datetime(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP(3)),
	`updated_at` datetime(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP(3)),
	CONSTRAINT `user_types_id` PRIMARY KEY(`id`),
	CONSTRAINT `user_types_type_key_unique` UNIQUE(`type_key`)
);
--> statement-breakpoint
ALTER TABLE `users` ADD `user_type_id` bigint unsigned;--> statement-breakpoint
ALTER TABLE `users` ADD CONSTRAINT `users_user_type_id_user_types_id_fk` FOREIGN KEY (`user_type_id`) REFERENCES `user_types`(`id`) ON DELETE set null ON UPDATE cascade;