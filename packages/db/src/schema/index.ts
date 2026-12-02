/**
 * packages/db/src/schema/index.ts
 *
 * Barrel export for all Drizzle schema files.
 *
 * Chassis schema (client-portal template):
 *   - Auth + identity: users, user_sessions, accounts, verification_tokens,
 *     user_credentials, account_security_tokens, user_trusted_devices,
 *     user_2fa_* (TOTP / recovery codes / WebAuthn / push / email OTP)
 *   - Chat orchestrator: chat_sessions, chat_messages, agent_invocations,
 *     agent_web_fetches
 *   - Observability + governance: audit_log, security_events, pending_actions
 *   - Tenant + integrations: clients, client_connections
 *
 * Required JSDoc convention:
 *   Every table declaration MUST have a JSDoc tenant-scope annotation
 *   directly above the `mysqlTable(...)` call. See ./agent_invocations.ts
 *   or ./security_events.ts for live examples. The build-scoped-tables.ts
 *   script scans this directory and produces scoped-tables.json. CI fails
 *   if the JSON is out of sync.
 */

export * from './account_security_tokens';
export * from './accounts';
export * from './agent_invocations';
export * from './agent_web_fetches';
export * from './builder_mcp_keys';
export * from './audit_log';
export * from './chat_messages';
export * from './chat_sessions';
export * from './client_connections';
export * from './clients';
export * from './pending_actions';
export * from './scheduled_cron_overrides';
export * from './security_events';
export * from './user_2fa_email_otp_secrets';
export * from './user_2fa_push_subscriptions';
export * from './user_2fa_recovery_codes';
export * from './user_2fa_secrets';
export * from './user_2fa_webauthn_credentials';
export * from './user_credentials';
export * from './user_trusted_devices';
export * from './user_sessions';
export * from './user_types';
export * from './users';
export * from './verification_tokens';
export * from './workflow_feedback';
export * from './workflow_releases';
