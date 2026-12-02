CREATE TABLE `account_security_tokens` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`kind` enum('self_service_force_reauth','two_factor_disable','two_factor_regenerate_codes','webauthn_disable_credential','webauthn_disable_full','trusted_device_untrust','trusted_device_untrust_all','push_disable_subscription','push_disable_full','email_otp_disable','credentials_password_reset') NOT NULL,
	`request_source` enum('self_service') NOT NULL,
	`requested_ip` varchar(45),
	`issued_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`expires_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`redeemed_at` datetime(3),
	`redeemed_ip` varchar(45),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	CONSTRAINT `account_security_tokens_id` PRIMARY KEY(`id`),
	CONSTRAINT `account_security_tokens_token_hash_uniq` UNIQUE(`token_hash`)
);
--> statement-breakpoint
CREATE TABLE `accounts` (
	`user_id` bigint unsigned NOT NULL,
	`type` varchar(50) NOT NULL,
	`provider` varchar(100) NOT NULL,
	`provider_account_id` varchar(255) NOT NULL,
	`refresh_token` text,
	`access_token` text,
	`expires_at` int,
	`token_type` varchar(50),
	`scope` varchar(512),
	`id_token` text,
	`session_state` varchar(255),
	CONSTRAINT `accounts_provider_provider_account_id_pk` PRIMARY KEY(`provider`,`provider_account_id`)
);
--> statement-breakpoint
CREATE TABLE `agent_auth_keys` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`agent_slug` varchar(100) NOT NULL,
	`environment` enum('production','staging','development') NOT NULL,
	`hmac_secret` varchar(64) NOT NULL,
	`label` varchar(200) NOT NULL,
	`last_rotated_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`expires_at` datetime(3) NOT NULL,
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`revoked_at` datetime(3),
	CONSTRAINT `agent_auth_keys_id` PRIMARY KEY(`id`),
	CONSTRAINT `agent_auth_keys_slug_env_uq` UNIQUE(`agent_slug`,`environment`)
);
--> statement-breakpoint
CREATE TABLE `agent_invocations` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`agent_id` varchar(100) NOT NULL,
	`agent_name` varchar(200) NOT NULL,
	`model` varchar(100) NOT NULL,
	`input_tokens` int NOT NULL DEFAULT 0,
	`output_tokens` int NOT NULL DEFAULT 0,
	`cost_usd` decimal(10,4) NOT NULL DEFAULT '0.0000',
	`chat_session_id` bigint unsigned,
	`user_id` bigint unsigned,
	`started_at` datetime(3) NOT NULL,
	`completed_at` datetime(3),
	`error_message` text,
	`output_text` longtext,
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`deleted_at` datetime(3),
	CONSTRAINT `agent_invocations_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `agent_web_fetches` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`workspace_id` int NOT NULL,
	`agent_template_id` int NOT NULL,
	`chat_session_id` bigint unsigned,
	`url_requested` varchar(2048) NOT NULL,
	`url_final` varchar(2048),
	`http_status` int,
	`redirect_count` int,
	`response_chars` int,
	`duration_ms` int,
	`status` enum('pending','success','http_error','ssrf_blocked','redirect_limit','size_limit','timeout','rate_limited','disabled','fetch_error') NOT NULL DEFAULT 'pending',
	`error_detail` text,
	`caller_ip` varchar(45),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`completed_at` datetime(3),
	CONSTRAINT `agent_web_fetches_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `agent_web_screenshots` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`workspace_id` int NOT NULL,
	`agent_template_id` int NOT NULL,
	`chat_session_id` bigint unsigned,
	`url_requested` varchar(2048) NOT NULL,
	`screenshot_url` varchar(2048),
	`serve_token` varchar(64),
	`image_base64` mediumtext,
	`image_content_type` varchar(100),
	`token_expires_at` datetime(3),
	`vendor` varchar(40),
	`http_status` int,
	`width_px` int,
	`height_px` int,
	`duration_ms` int,
	`status` enum('pending','success','ssrf_blocked','vendor_error','invalid_response','timeout','rate_limited','disabled','fetch_error') NOT NULL DEFAULT 'pending',
	`error_detail` text,
	`caller_ip` varchar(45),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`completed_at` datetime(3),
	CONSTRAINT `agent_web_screenshots_id` PRIMARY KEY(`id`),
	CONSTRAINT `agent_web_screenshots_serve_token_uq` UNIQUE(`serve_token`)
);
--> statement-breakpoint
CREATE TABLE `audit_log` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`action_type` varchar(100) NOT NULL,
	`actor_user_id` bigint unsigned,
	`target_type` varchar(50),
	`target_id` bigint unsigned,
	`payload_json` json NOT NULL,
	`audit_reason` text,
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`redacted_at` datetime(3),
	CONSTRAINT `audit_log_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `chat_claim_tokens` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`chat_session_id` bigint unsigned NOT NULL,
	`email` varchar(254) NOT NULL,
	`token_hash` char(64) NOT NULL,
	`minted_at` datetime(3) NOT NULL,
	`expires_at` datetime(3) NOT NULL,
	`claimed_at` datetime(3),
	`claimed_by_user_id` bigint unsigned,
	`email_provider_message_id` varchar(200),
	`created_at` datetime(3) NOT NULL,
	CONSTRAINT `chat_claim_tokens_id` PRIMARY KEY(`id`),
	CONSTRAINT `chat_claim_tokens_chat_session_uniq` UNIQUE(`chat_session_id`),
	CONSTRAINT `chat_claim_tokens_token_hash_uniq` UNIQUE(`token_hash`)
);
--> statement-breakpoint
CREATE TABLE `chat_messages` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`chat_session_id` bigint unsigned NOT NULL,
	`role` enum('user','assistant','system','tool') NOT NULL,
	`content_markdown` mediumtext NOT NULL,
	`structured_payload` json,
	`agent_invocation_id` bigint unsigned,
	`idempotency_key` varchar(64),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`deleted_at` datetime(3),
	CONSTRAINT `chat_messages_id` PRIMARY KEY(`id`),
	CONSTRAINT `chat_messages_session_idem_uk` UNIQUE(`chat_session_id`,`idempotency_key`)
);
--> statement-breakpoint
CREATE TABLE `chat_sessions` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`name` varchar(200) NOT NULL,
	`owner_user_id` bigint unsigned,
	`client_id` bigint unsigned,
	`status` enum('active','archived') NOT NULL DEFAULT 'active',
	`session_type` enum('anonymous','signed_in','admin_helper','client_onboarding') NOT NULL DEFAULT 'anonymous',
	`last_message_at` datetime(3),
	`converted_at` datetime(3),
	`devjock_chat_id` varchar(128),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`updated_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	CONSTRAINT `chat_sessions_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `client_connections` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`tenant_id` int NOT NULL,
	`client_id` bigint unsigned NOT NULL,
	`provider` varchar(40) NOT NULL,
	`status` enum('pending','connected','revoked','error','paused') NOT NULL DEFAULT 'pending',
	`encrypted_access_token` mediumtext,
	`encrypted_refresh_token` mediumtext,
	`encryption_key_id` varchar(64),
	`token_expires_at` datetime(3),
	`scopes_json` json,
	`external_account_id` varchar(255),
	`external_property_id` varchar(255),
	`external_metadata_json` json,
	`last_metrics_json` json,
	`connected_at` datetime(3),
	`last_synced_at` datetime(3),
	`error_message` varchar(1000),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`updated_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	CONSTRAINT `client_connections_id` PRIMARY KEY(`id`),
	CONSTRAINT `client_connections_client_provider_uq` UNIQUE(`client_id`,`provider`)
);
--> statement-breakpoint
CREATE TABLE `clients` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`name` varchar(200) NOT NULL,
	`primary_contact_email` varchar(255),
	`primary_contact_name` varchar(200),
	`status` enum('active','suspended','closed','migrated_legacy') NOT NULL DEFAULT 'active',
	`last_digest_sent_at` datetime(3),
	`digest_subscription_status` enum('subscribed','unsubscribed') NOT NULL DEFAULT 'subscribed',
	`digest_recipient_email` varchar(254),
	`stripe_customer_id` varchar(255),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`updated_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	CONSTRAINT `clients_id` PRIMARY KEY(`id`),
	CONSTRAINT `clients_stripe_customer_id_uq` UNIQUE(`stripe_customer_id`)
);
--> statement-breakpoint
CREATE TABLE `content_pillars` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`target_type` enum('client','prospect_session') NOT NULL,
	`target_id` bigint unsigned NOT NULL,
	`tenant_id` int NOT NULL,
	`brand_label` varchar(120),
	`pillar_name` varchar(200) NOT NULL,
	`pillar_description_markdown` mediumtext NOT NULL,
	`supporting_topics_json` json NOT NULL,
	`positioning_rationale_markdown` mediumtext NOT NULL,
	`quality_score` decimal(3,2),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`updated_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	CONSTRAINT `content_pillars_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `email_context_messages` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`gmail_message_id` varchar(255) NOT NULL,
	`thread_id` varchar(255),
	`mailbox` varchar(255) NOT NULL,
	`role` varchar(20) NOT NULL,
	`direction` varchar(10) NOT NULL,
	`masked_from` varchar(255),
	`masked_to` varchar(255),
	`counterparty_domain` varchar(255),
	`subject` varchar(500),
	`category` varchar(40),
	`matched_client_id` bigint unsigned,
	`body_summary` text,
	`action_items_json` text,
	`internal_date` datetime(3),
	`fetched_at` datetime(3) NOT NULL,
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `email_context_messages_id` PRIMARY KEY(`id`),
	CONSTRAINT `email_context_messages_gmail_message_id_uq` UNIQUE(`gmail_message_id`)
);
--> statement-breakpoint
CREATE TABLE `email_context_meta` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`last_refreshed_at` datetime(3),
	`last_run_stats_json` json,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `email_context_meta_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `mcp_api_keys` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`client_id` bigint unsigned,
	`label` varchar(200) NOT NULL,
	`jwt_hash` varchar(128) NOT NULL,
	`scope_json` json NOT NULL,
	`last_used_at` datetime(3),
	`expires_at` datetime(3) NOT NULL,
	`last_rotated_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`revoked_at` datetime(3),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	CONSTRAINT `mcp_api_keys_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `pending_actions` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`action_type` varchar(100) NOT NULL,
	`proposer_user_id` bigint unsigned NOT NULL,
	`approver_user_id` bigint unsigned,
	`status` enum('pending','approved','rejected','cancelled','executed') NOT NULL DEFAULT 'pending',
	`proposal_json` json NOT NULL,
	`decision_reason` text,
	`proposed_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`decided_at` datetime(3),
	`executed_at` datetime(3),
	CONSTRAINT `pending_actions_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `personae` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`target_type` enum('client','prospect_session') NOT NULL,
	`target_id` bigint unsigned NOT NULL,
	`tenant_id` int NOT NULL,
	`brand_label` varchar(120),
	`persona_name` varchar(200) NOT NULL,
	`role_title` varchar(200),
	`demographics_json` json NOT NULL,
	`psychographics_markdown` mediumtext NOT NULL,
	`pain_points_markdown` mediumtext NOT NULL,
	`goals_markdown` mediumtext NOT NULL,
	`channels_json` json NOT NULL,
	`quality_score` decimal(3,2),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`updated_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	CONSTRAINT `personae_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `security_events` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`event_type` varchar(100) NOT NULL,
	`severity` enum('low','medium','high','critical') NOT NULL,
	`actor_user_id` bigint unsigned,
	`source_ip` varchar(45),
	`payload_json` json NOT NULL,
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`alerted_at` datetime(3),
	CONSTRAINT `security_events_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `stored_files` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`tenant_id` int NOT NULL,
	`client_id` bigint unsigned,
	`uploaded_by_admin_user_id` bigint unsigned NOT NULL,
	`provider` varchar(40) NOT NULL,
	`bucket` varchar(255) NOT NULL,
	`object_key` varchar(512) NOT NULL,
	`original_filename` varchar(255) NOT NULL,
	`content_type` varchar(255) NOT NULL,
	`size_bytes` bigint unsigned NOT NULL,
	`checksum_sha256` char(64),
	`category` enum('image','pdf','document','design','other') NOT NULL DEFAULT 'other',
	`caption` mediumtext,
	`status` enum('pending','uploaded','deleted') NOT NULL DEFAULT 'pending',
	`uploaded_at` datetime(3),
	`deleted_at` datetime(3),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`updated_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	CONSTRAINT `stored_files_id` PRIMARY KEY(`id`),
	CONSTRAINT `stored_files_object_key_uq` UNIQUE(`object_key`)
);
--> statement-breakpoint
CREATE TABLE `user_2fa_email_otp_secrets` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`code_hash` char(64) NOT NULL,
	`sent_to_email` varchar(255) NOT NULL,
	`generation_batch_id` varchar(36) NOT NULL,
	`expires_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`consumed_at` datetime(3),
	`consumed_ip` varchar(45),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	CONSTRAINT `user_2fa_email_otp_secrets_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `user_2fa_push_subscriptions` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`endpoint` varchar(2048) NOT NULL,
	`p256dh_key` blob NOT NULL,
	`auth_key` blob NOT NULL,
	`device_name` varchar(100),
	`user_agent` varchar(500),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`last_used_at` datetime(3),
	`confirmed_at` datetime(3),
	`disabled_at` datetime(3),
	CONSTRAINT `user_2fa_push_subscriptions_id` PRIMARY KEY(`id`),
	CONSTRAINT `user_2fa_push_subscriptions_endpoint_uniq` UNIQUE(`endpoint`(768))
);
--> statement-breakpoint
CREATE TABLE `user_2fa_recovery_codes` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`code_hash` varchar(64) NOT NULL,
	`generation_batch_id` varchar(36) NOT NULL,
	`issued_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`used_at` datetime(3),
	`used_ip` varchar(45),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	CONSTRAINT `user_2fa_recovery_codes_id` PRIMARY KEY(`id`),
	CONSTRAINT `user_2fa_recovery_codes_code_hash_uniq` UNIQUE(`code_hash`)
);
--> statement-breakpoint
CREATE TABLE `user_2fa_secrets` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`encrypted_secret` varchar(512) NOT NULL,
	`encryption_key_id` varchar(64) NOT NULL DEFAULT 'default',
	`enrolled_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`disabled_at` datetime(3),
	`last_used_at` datetime(3),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`updated_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	CONSTRAINT `user_2fa_secrets_id` PRIMARY KEY(`id`),
	CONSTRAINT `user_2fa_secrets_active_user_uniq` UNIQUE(`user_id`,`disabled_at`)
);
--> statement-breakpoint
CREATE TABLE `user_2fa_webauthn_credentials` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`credential_id` varchar(255) NOT NULL,
	`public_key` blob NOT NULL,
	`counter` bigint unsigned NOT NULL DEFAULT 0,
	`transports` json,
	`device_name` varchar(100) NOT NULL,
	`aaguid` varchar(36),
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`last_used_at` datetime(3),
	`disabled_at` datetime(3),
	CONSTRAINT `user_2fa_webauthn_credentials_id` PRIMARY KEY(`id`),
	CONSTRAINT `user_2fa_webauthn_credentials_credential_id_uniq` UNIQUE(`credential_id`)
);
--> statement-breakpoint
CREATE TABLE `user_credentials` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`password_hash` varchar(100) NOT NULL,
	`hash_scheme` enum('bcrypt','legacy_md5') NOT NULL,
	`imported_from_legacy_at` datetime(3),
	`upgraded_at` datetime(3),
	`failed_attempt_count` int unsigned NOT NULL DEFAULT 0,
	`locked_until` datetime(3),
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `user_credentials_id` PRIMARY KEY(`id`),
	CONSTRAINT `user_credentials_user_id_uq` UNIQUE(`user_id`)
);
--> statement-breakpoint
CREATE TABLE `user_trusted_devices` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`device_name` varchar(100) NOT NULL,
	`user_agent_label` varchar(100) NOT NULL,
	`truncated_ip` varchar(45),
	`trusted_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`last_used_at` datetime(3),
	`expires_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`disabled_at` datetime(3),
	CONSTRAINT `user_trusted_devices_id` PRIMARY KEY(`id`),
	CONSTRAINT `user_trusted_devices_token_hash_uniq` UNIQUE(`token_hash`)
);
--> statement-breakpoint
CREATE TABLE `user_sessions` (
	`session_token` varchar(255) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`expires` datetime(3) NOT NULL,
	CONSTRAINT `user_sessions_session_token` PRIMARY KEY(`session_token`)
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`email` varchar(255) NOT NULL,
	`name` varchar(200),
	`role` enum('founder','pm','dev','creative','ad_specialist','client_user') NOT NULL DEFAULT 'client_user',
	`google_sso_id` varchar(255),
	`image` varchar(512),
	`email_verified` datetime(3),
	`deleted_at` datetime(3),
	`session_version_bumped_at` datetime(3),
	`two_factor_enabled_at` datetime(3),
	`last_two_factor_used_at` datetime(3),
	`daily_guidance_enabled` boolean NOT NULL DEFAULT true,
	`created_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	`updated_at` datetime(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
	CONSTRAINT `users_id` PRIMARY KEY(`id`),
	CONSTRAINT `users_email_unique` UNIQUE(`email`),
	CONSTRAINT `users_google_sso_id_unique` UNIQUE(`google_sso_id`)
);
--> statement-breakpoint
CREATE TABLE `verification_tokens` (
	`identifier` varchar(255) NOT NULL,
	`token` varchar(255) NOT NULL,
	`expires` datetime(3) NOT NULL,
	CONSTRAINT `verification_tokens_identifier_token_pk` PRIMARY KEY(`identifier`,`token`)
);
--> statement-breakpoint
ALTER TABLE `account_security_tokens` ADD CONSTRAINT `account_security_tokens_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE `accounts` ADD CONSTRAINT `accounts_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `agent_invocations` ADD CONSTRAINT `agent_invocations_chat_session_id_chat_sessions_id_fk` FOREIGN KEY (`chat_session_id`) REFERENCES `chat_sessions`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `agent_invocations` ADD CONSTRAINT `agent_invocations_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `agent_web_fetches` ADD CONSTRAINT `agent_web_fetches_chat_session_id_chat_sessions_id_fk` FOREIGN KEY (`chat_session_id`) REFERENCES `chat_sessions`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `agent_web_screenshots` ADD CONSTRAINT `agent_web_screenshots_chat_session_id_chat_sessions_id_fk` FOREIGN KEY (`chat_session_id`) REFERENCES `chat_sessions`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `chat_claim_tokens` ADD CONSTRAINT `chat_claim_tokens_chat_session_id_chat_sessions_id_fk` FOREIGN KEY (`chat_session_id`) REFERENCES `chat_sessions`(`id`) ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE `chat_claim_tokens` ADD CONSTRAINT `chat_claim_tokens_claimed_by_user_id_users_id_fk` FOREIGN KEY (`claimed_by_user_id`) REFERENCES `users`(`id`) ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE `chat_messages` ADD CONSTRAINT `chat_messages_chat_session_id_chat_sessions_id_fk` FOREIGN KEY (`chat_session_id`) REFERENCES `chat_sessions`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `chat_messages` ADD CONSTRAINT `chat_messages_agent_invocation_id_agent_invocations_id_fk` FOREIGN KEY (`agent_invocation_id`) REFERENCES `agent_invocations`(`id`) ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `chat_sessions` ADD CONSTRAINT `chat_sessions_owner_user_id_users_id_fk` FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `client_connections` ADD CONSTRAINT `client_connections_client_id_clients_id_fk` FOREIGN KEY (`client_id`) REFERENCES `clients`(`id`) ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE `pending_actions` ADD CONSTRAINT `pending_actions_proposer_user_id_users_id_fk` FOREIGN KEY (`proposer_user_id`) REFERENCES `users`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `pending_actions` ADD CONSTRAINT `pending_actions_approver_user_id_users_id_fk` FOREIGN KEY (`approver_user_id`) REFERENCES `users`(`id`) ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `stored_files` ADD CONSTRAINT `stored_files_client_id_clients_id_fk` FOREIGN KEY (`client_id`) REFERENCES `clients`(`id`) ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE `stored_files` ADD CONSTRAINT `stored_files_uploaded_by_admin_user_id_users_id_fk` FOREIGN KEY (`uploaded_by_admin_user_id`) REFERENCES `users`(`id`) ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE `user_2fa_email_otp_secrets` ADD CONSTRAINT `user_2fa_email_otp_secrets_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE `user_2fa_push_subscriptions` ADD CONSTRAINT `user_2fa_push_subscriptions_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE `user_2fa_recovery_codes` ADD CONSTRAINT `user_2fa_recovery_codes_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE `user_2fa_secrets` ADD CONSTRAINT `user_2fa_secrets_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE `user_2fa_webauthn_credentials` ADD CONSTRAINT `user_2fa_webauthn_credentials_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE `user_credentials` ADD CONSTRAINT `user_credentials_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE `user_trusted_devices` ADD CONSTRAINT `user_trusted_devices_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE `user_sessions` ADD CONSTRAINT `user_sessions_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `account_security_tokens_user_kind_idx` ON `account_security_tokens` (`user_id`,`kind`);--> statement-breakpoint
CREATE INDEX `account_security_tokens_expires_at_idx` ON `account_security_tokens` (`expires_at`);--> statement-breakpoint
CREATE INDEX `accounts_user_idx` ON `accounts` (`user_id`);--> statement-breakpoint
CREATE INDEX `agent_invocations_agent_started_idx` ON `agent_invocations` (`agent_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `agent_invocations_chat_session_idx` ON `agent_invocations` (`chat_session_id`);--> statement-breakpoint
CREATE INDEX `agent_invocations_started_at_idx` ON `agent_invocations` (`started_at`);--> statement-breakpoint
CREATE INDEX `agent_web_fetches_session_status_created_idx` ON `agent_web_fetches` (`chat_session_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_web_fetches_workspace_status_created_idx` ON `agent_web_fetches` (`workspace_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_web_fetches_created_at_idx` ON `agent_web_fetches` (`created_at`);--> statement-breakpoint
CREATE INDEX `agent_web_screenshots_session_status_created_idx` ON `agent_web_screenshots` (`chat_session_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_web_screenshots_workspace_status_created_idx` ON `agent_web_screenshots` (`workspace_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `agent_web_screenshots_created_at_idx` ON `agent_web_screenshots` (`created_at`);--> statement-breakpoint
CREATE INDEX `audit_log_action_type_created_idx` ON `audit_log` (`action_type`,`created_at`);--> statement-breakpoint
CREATE INDEX `audit_log_actor_idx` ON `audit_log` (`actor_user_id`);--> statement-breakpoint
CREATE INDEX `audit_log_target_idx` ON `audit_log` (`target_type`,`target_id`);--> statement-breakpoint
CREATE INDEX `audit_log_created_at_idx` ON `audit_log` (`created_at`);--> statement-breakpoint
CREATE INDEX `audit_log_target_created_covering_idx` ON `audit_log` (`target_type`,`target_id`,`created_at` DESC,`action_type`);--> statement-breakpoint
CREATE INDEX `chat_claim_tokens_expires_claimed_idx` ON `chat_claim_tokens` (`expires_at`,`claimed_at`);--> statement-breakpoint
CREATE INDEX `chat_claim_tokens_claimed_by_user_idx` ON `chat_claim_tokens` (`claimed_by_user_id`);--> statement-breakpoint
CREATE INDEX `chat_messages_session_created_idx` ON `chat_messages` (`chat_session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `chat_sessions_owner_status_idx` ON `chat_sessions` (`owner_user_id`,`status`);--> statement-breakpoint
CREATE INDEX `chat_sessions_client_status_idx` ON `chat_sessions` (`client_id`,`status`);--> statement-breakpoint
CREATE INDEX `chat_sessions_last_message_at_idx` ON `chat_sessions` (`last_message_at`);--> statement-breakpoint
CREATE INDEX `chat_sessions_anonymous_idx` ON `chat_sessions` (`owner_user_id`,`last_message_at`);--> statement-breakpoint
CREATE INDEX `chat_sessions_converted_at_idx` ON `chat_sessions` (`converted_at`);--> statement-breakpoint
CREATE INDEX `chat_sessions_owner_session_type_last_message_idx` ON `chat_sessions` (`owner_user_id`,`session_type`,`last_message_at`);--> statement-breakpoint
CREATE INDEX `client_connections_tenant_provider_idx` ON `client_connections` (`tenant_id`,`provider`);--> statement-breakpoint
CREATE INDEX `client_connections_status_updated_idx` ON `client_connections` (`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `clients_status_idx` ON `clients` (`status`);--> statement-breakpoint
CREATE INDEX `clients_primary_contact_email_idx` ON `clients` (`primary_contact_email`);--> statement-breakpoint
CREATE INDEX `content_pillars_tenant_target_idx` ON `content_pillars` (`tenant_id`,`target_type`,`target_id`);--> statement-breakpoint
CREATE INDEX `email_context_messages_role_internal_date_idx` ON `email_context_messages` (`role`,`internal_date`);--> statement-breakpoint
CREATE INDEX `email_context_messages_mailbox_internal_date_idx` ON `email_context_messages` (`mailbox`,`internal_date`);--> statement-breakpoint
CREATE INDEX `mcp_api_keys_client_revoked_idx` ON `mcp_api_keys` (`client_id`,`revoked_at`);--> statement-breakpoint
CREATE INDEX `mcp_api_keys_jwt_hash_idx` ON `mcp_api_keys` (`jwt_hash`);--> statement-breakpoint
CREATE INDEX `mcp_api_keys_expires_at_idx` ON `mcp_api_keys` (`expires_at`);--> statement-breakpoint
CREATE INDEX `pending_actions_status_proposed_idx` ON `pending_actions` (`status`,`proposed_at`);--> statement-breakpoint
CREATE INDEX `pending_actions_proposer_idx` ON `pending_actions` (`proposer_user_id`);--> statement-breakpoint
CREATE INDEX `pending_actions_approver_idx` ON `pending_actions` (`approver_user_id`);--> statement-breakpoint
CREATE INDEX `personae_tenant_target_idx` ON `personae` (`tenant_id`,`target_type`,`target_id`);--> statement-breakpoint
CREATE INDEX `security_events_event_type_created_idx` ON `security_events` (`event_type`,`created_at`);--> statement-breakpoint
CREATE INDEX `security_events_severity_created_idx` ON `security_events` (`severity`,`created_at`);--> statement-breakpoint
CREATE INDEX `security_events_actor_idx` ON `security_events` (`actor_user_id`);--> statement-breakpoint
CREATE INDEX `stored_files_tenant_status_idx` ON `stored_files` (`tenant_id`,`status`);--> statement-breakpoint
CREATE INDEX `stored_files_client_status_idx` ON `stored_files` (`client_id`,`status`);--> statement-breakpoint
CREATE INDEX `stored_files_status_created_idx` ON `stored_files` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `stored_files_uploader_idx` ON `stored_files` (`uploaded_by_admin_user_id`);--> statement-breakpoint
CREATE INDEX `user_2fa_email_otp_secrets_user_idx` ON `user_2fa_email_otp_secrets` (`user_id`);--> statement-breakpoint
CREATE INDEX `user_2fa_email_otp_secrets_user_active_idx` ON `user_2fa_email_otp_secrets` (`user_id`,`consumed_at`);--> statement-breakpoint
CREATE INDEX `user_2fa_email_otp_secrets_expiry_idx` ON `user_2fa_email_otp_secrets` (`expires_at`,`consumed_at`);--> statement-breakpoint
CREATE INDEX `user_2fa_push_subscriptions_user_active_idx` ON `user_2fa_push_subscriptions` (`user_id`,`disabled_at`);--> statement-breakpoint
CREATE INDEX `user_2fa_recovery_codes_user_batch_used_idx` ON `user_2fa_recovery_codes` (`user_id`,`generation_batch_id`,`used_at`);--> statement-breakpoint
CREATE INDEX `user_2fa_recovery_codes_user_idx` ON `user_2fa_recovery_codes` (`user_id`);--> statement-breakpoint
CREATE INDEX `user_2fa_secrets_user_idx` ON `user_2fa_secrets` (`user_id`);--> statement-breakpoint
CREATE INDEX `user_2fa_webauthn_credentials_user_active_idx` ON `user_2fa_webauthn_credentials` (`user_id`,`disabled_at`);--> statement-breakpoint
CREATE INDEX `user_trusted_devices_user_active_idx` ON `user_trusted_devices` (`user_id`,`disabled_at`,`expires_at`);--> statement-breakpoint
CREATE INDEX `user_sessions_user_idx` ON `user_sessions` (`user_id`);--> statement-breakpoint
CREATE INDEX `user_sessions_expires_idx` ON `user_sessions` (`expires`);--> statement-breakpoint
CREATE INDEX `users_role_idx` ON `users` (`role`);
