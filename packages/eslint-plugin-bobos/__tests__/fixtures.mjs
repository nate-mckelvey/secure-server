/**
 * Shared test fixtures for the eslint-plugin-bobos rule tests.
 *
 * The fixture is a frozen mini-schema that exercises every scope kind:
 *   - chatSessions / chat_sessions       — client
 *   - users / users                      — user
 *   - chatMessages / chat_messages       — inherited (parent=chat_sessions)
 *   - auditLog / audit_log               — admin-context
 *   - leadCaptureForms / lead_capture_forms — platform
 *
 * Tests inject this fixture via `_setCacheForTest()` so they don't depend
 * on the on-disk packages/db/scoped-tables.json shape changing over time.
 */

export const FIXTURE_ENTRIES = [
  {
    table: 'chat_sessions',
    variable: 'chatSessions',
    scope: 'client',
    file: 'packages/db/src/schema/chat_sessions.ts',
    line: 1,
  },
  {
    table: 'users',
    variable: 'users',
    scope: 'user',
    file: 'packages/db/src/schema/users.ts',
    line: 1,
  },
  {
    table: 'chat_messages',
    variable: 'chatMessages',
    scope: 'inherited',
    parent: 'chat_sessions',
    file: 'packages/db/src/schema/chat_messages.ts',
    line: 1,
  },
  {
    table: 'audit_log',
    variable: 'auditLog',
    scope: 'admin-context',
    file: 'packages/db/src/schema/audit_log.ts',
    line: 1,
  },
  {
    table: 'lead_capture_forms',
    variable: 'leadCaptureForms',
    scope: 'platform',
    file: 'packages/db/src/schema/lead_capture_forms.ts',
    line: 1,
  },
];
