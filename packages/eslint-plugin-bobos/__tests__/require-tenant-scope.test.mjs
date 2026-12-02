/**
 * Tests for `bobos/require-tenant-scope`.
 *
 * Scope coverage:
 *   - client: missing where(clientId) flagged; .where(eq(table.clientId, …)) passes
 *   - user: missing where(userId) flagged; any user-keyed prop passes
 *   - inherited: missing innerJoin(parent) flagged; with innerJoin passes
 *   - admin-context: outside adminScopedQuery flagged; inside passes
 *   - platform: never flagged
 *   - INSERTs: never flagged regardless of scope
 *   - adminScopedQuery wrapper: SELECT/UPDATE/DELETE inside callback exempt
 */

import { RuleTester } from 'eslint';
import { describe, it, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tsParser = require('@typescript-eslint/parser');
const rule = require('../rules/require-tenant-scope');
const { _setCacheForTest, _resetCache } = require('../lib/scoped-tables');
import { FIXTURE_ENTRIES } from './fixtures.mjs';

const tester = new RuleTester({
  languageOptions: {
    parser: tsParser,
    parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
  },
});

describe('require-tenant-scope', () => {
  beforeEach(() => {
    _resetCache();
    _setCacheForTest(FIXTURE_ENTRIES);
  });

  it('runs', () => {
    tester.run('require-tenant-scope', rule, {
      valid: [
        // client-scoped with explicit clientId filter
        {
          code: `import { db, chatSessions, eq } from '@client/db';
            await db.select().from(chatSessions).where(eq(chatSessions.clientId, 5));`,
        },
        // client-scoped with clientId inside an innerJoin condition
        {
          code: `import { db, chatSessions, users, eq, and } from '@client/db';
            await db.select().from(chatSessions)
              .innerJoin(users, and(eq(chatSessions.ownerUserId, users.id), eq(chatSessions.clientId, 5)));`,
        },
        // user-scoped with userId filter
        {
          code: `import { db, users, eq } from '@client/db';
            await db.select().from(users).where(eq(users.id, 7));`,
        },
        // user-scoped with sessionToken filter (alternate row-owner column)
        {
          code: `import { db, users, eq } from '@client/db';
            await db.select().from(users).where(eq(users.sessionToken, 'abc'));`,
        },
        // inherited-scoped chat_messages joined to chat_sessions
        {
          code: `import { db, chatMessages, chatSessions, eq, and } from '@client/db';
            await db.select().from(chatMessages)
              .innerJoin(chatSessions, eq(chatMessages.chatSessionId, chatSessions.id))
              .where(eq(chatSessions.clientId, 5));`,
        },
        // admin-context wrapped in adminScopedQuery
        {
          code: `import { db, auditLog } from '@client/db';
            import { adminScopedQuery } from '../lib/audit-log';
            await adminScopedQuery('investigating-incident', () =>
              db.select().from(auditLog)
            );`,
        },
        // admin-context UPDATE wrapped in adminScopedQuery
        {
          code: `import { db, auditLog, eq } from '@client/db';
            import { adminScopedQuery } from '../lib/audit-log';
            await adminScopedQuery('redacting-pii', () =>
              db.update(auditLog).set({ redactedAt: new Date() }).where(eq(auditLog.id, 1))
            );`,
        },
        // platform-scoped — no filter required
        {
          code: `import { db, leadCaptureForms } from '@client/db';
            await db.select().from(leadCaptureForms);`,
        },
        // INSERTs never flagged (any scope)
        {
          code: `import { db, chatSessions } from '@client/db';
            await db.insert(chatSessions).values({ name: 'x', ownerUserId: 1 });`,
        },
        {
          code: `import { db, auditLog } from '@client/db';
            await db.insert(auditLog).values({ actionType: 'auth.signin_success', payloadJson: {} });`,
        },
        // Identifier that doesn't match any scoped-table variable name
        {
          code: `import { db, otherTable } from '@client/db';
            await db.select().from(otherTable);`,
        },
      ],
      invalid: [
        // client-scoped without where()
        {
          code: `import { db, chatSessions } from '@client/db';
            await db.select().from(chatSessions);`,
          errors: [{ messageId: 'missingClientFilter' }],
        },
        // client-scoped where() that doesn't reference clientId
        {
          code: `import { db, chatSessions, eq } from '@client/db';
            await db.select().from(chatSessions).where(eq(chatSessions.id, 1));`,
          errors: [{ messageId: 'missingClientFilter' }],
        },
        // user-scoped without where()
        {
          code: `import { db, users } from '@client/db';
            await db.select().from(users);`,
          errors: [{ messageId: 'missingUserFilter' }],
        },
        // user-scoped where() that references a non-row-owner column
        {
          code: `import { db, users, eq } from '@client/db';
            await db.select().from(users).where(eq(users.role, 'founder'));`,
          errors: [{ messageId: 'missingUserFilter' }],
        },
        // inherited-scoped without innerJoin to parent
        {
          code: `import { db, chatMessages, eq } from '@client/db';
            await db.select().from(chatMessages).where(eq(chatMessages.id, 5));`,
          errors: [{ messageId: 'inheritedMissingJoin' }],
        },
        // admin-context SELECT outside adminScopedQuery
        {
          code: `import { db, auditLog } from '@client/db';
            await db.select().from(auditLog);`,
          errors: [{ messageId: 'adminContextNotWrapped' }],
        },
        // admin-context UPDATE outside adminScopedQuery
        {
          code: `import { db, auditLog, eq } from '@client/db';
            await db.update(auditLog).set({ redactedAt: new Date() }).where(eq(auditLog.id, 1));`,
          errors: [{ messageId: 'adminContextNotWrapped' }],
        },
        // admin-context DELETE outside adminScopedQuery
        {
          code: `import { db, auditLog, eq } from '@client/db';
            await db.delete(auditLog).where(eq(auditLog.id, 1));`,
          errors: [{ messageId: 'adminContextNotWrapped' }],
        },
        // client-scoped UPDATE without where(clientId)
        {
          code: `import { db, chatSessions } from '@client/db';
            await db.update(chatSessions).set({ name: 'x' });`,
          errors: [{ messageId: 'missingClientFilter' }],
        },
        // client-scoped DELETE without where(clientId)
        {
          code: `import { db, chatSessions, eq } from '@client/db';
            await db.delete(chatSessions).where(eq(chatSessions.id, 1));`,
          errors: [{ messageId: 'missingClientFilter' }],
        },
      ],
    });
  });
});
