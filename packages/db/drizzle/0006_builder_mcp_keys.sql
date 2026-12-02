-- 0006_builder_mcp_keys.sql
--
-- Builder MCP (v4 review, Phase C) — personal keys for /api/mcp/builder.
-- One row per issued key, owned by one user (founder or builder); every
-- call made with it is attributed to that person in audit_log. The token is
-- shown once at issue; only its SHA-256 hex is stored.
--
-- New table only — no existing table is altered.
-- Idempotent: CREATE TABLE IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS `builder_mcp_keys` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `user_id` BIGINT UNSIGNED NOT NULL,
  `label` VARCHAR(100) NOT NULL,
  `token_hash` VARCHAR(64) NOT NULL,
  `created_by_user_id` BIGINT UNSIGNED NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
  `last_used_at` DATETIME(3) NULL,
  `expires_at` DATETIME(3) NOT NULL DEFAULT '1970-01-01 00:00:00.000',
  `revoked_at` DATETIME(3) NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `builder_mcp_keys_token_hash_uniq` (`token_hash`),
  KEY `builder_mcp_keys_user_active_idx` (`user_id`, `revoked_at`),
  CONSTRAINT `builder_mcp_keys_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE
);
