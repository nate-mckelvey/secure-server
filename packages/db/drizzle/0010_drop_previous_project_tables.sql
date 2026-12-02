-- 0010_drop_previous_project_tables.sql
--
-- R6 Part A (2026-10-29 code review) — drop six tables an earlier version of
-- this codebase used. Their features were removed in
-- R1–R3 and no code reads or writes them:
--
--   chat_claim_tokens       anonymous-chat → account claim flow (R1)
--   email_context_messages  context emailed in for agents (R1)
--   stored_files            agent file uploads (R1)
--   mcp_api_keys            the public MCP server (R2)
--   agent_auth_keys         per-agent HMAC keys for the old internal MCP
--   agent_web_screenshots   the web_screenshot agent tool (R3)
--
-- No other table has a foreign key to any of them, so they drop
-- independently. Production row counts are checked and a Cloudways backup is
-- taken before this migration is merged (a drop is only reversible from a
-- backup). One statement, so it applies all-or-nothing.
-- Idempotent: DROP TABLE IF EXISTS.

DROP TABLE IF EXISTS
  `chat_claim_tokens`,
  `email_context_messages`,
  `stored_files`,
  `mcp_api_keys`,
  `agent_auth_keys`,
  `agent_web_screenshots`;
