/**
 * Tests for `bobos/no-raw-query-on-scoped-table`.
 *
 * Coverage:
 *   - sql`SELECT … FROM <scoped>` — flagged
 *   - db.execute(sql`SELECT … FROM <scoped>`) — flagged
 *   - sql.raw('SELECT … FROM <scoped>') — flagged
 *   - pool.query('SELECT … FROM <scoped>') — flagged
 *   - sql`SELECT … FROM <platform>` — passes
 *   - sql`SELECT 1` (no table) — passes
 */

import { RuleTester } from 'eslint';
import { describe, it, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tsParser = require('@typescript-eslint/parser');
const rule = require('../rules/no-raw-query-on-scoped-table');
const { _setCacheForTest, _resetCache } = require('../lib/scoped-tables');
import { FIXTURE_ENTRIES } from './fixtures.mjs';

const tester = new RuleTester({
  languageOptions: {
    parser: tsParser,
    parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
  },
});

describe('no-raw-query-on-scoped-table', () => {
  beforeEach(() => {
    _resetCache();
    _setCacheForTest(FIXTURE_ENTRIES);
  });

  it('runs', () => {
    tester.run('no-raw-query-on-scoped-table', rule, {
      valid: [
        // Generic ping — no scoped table
        {
          code: 'import { db, sql } from "@client/db"; await db.execute(sql`SELECT 1`);',
        },
        // Platform-scoped table — allowed in raw SQL
        {
          code: 'import { db, sql } from "@client/db"; await db.execute(sql`SELECT * FROM lead_capture_forms WHERE active = 1`);',
        },
        // sql template that doesn't FROM/JOIN
        {
          code: 'import { sql } from "@client/db"; const expr = sql`values(\\`display_name\\`)`;',
        },
        // String containing scoped-table NAME but not a FROM/JOIN/etc clause
        {
          code: 'import { sql } from "@client/db"; const note = sql`-- chat_sessions table is for client conversations`;',
        },
      ],
      invalid: [
        // sql template against client-scoped table
        {
          code: 'import { sql } from "@client/db"; const result = sql`SELECT * FROM chat_sessions WHERE id = 1`;',
          errors: [{ messageId: 'rawQueryOnScoped' }],
        },
        // db.execute(sql`…`) against admin-context
        {
          code: 'import { db, sql } from "@client/db"; await db.execute(sql`SELECT id FROM audit_log WHERE actor_user_id = 1`);',
          errors: [{ messageId: 'rawQueryOnScoped' }],
        },
        // sql.raw('…') against client-scoped
        {
          code: 'import { sql } from "@client/db"; const expr = sql.raw("UPDATE chat_sessions SET name = ?");',
          errors: [{ messageId: 'rawQueryOnScoped' }],
        },
        // pool.query('SELECT …') string literal
        {
          code: 'const pool = {}; await pool.query("SELECT * FROM chat_messages WHERE id = 1");',
          errors: [{ messageId: 'rawQueryOnScoped' }],
        },
        // JOIN clause names a scoped table
        {
          code: 'import { db, sql } from "@client/db"; await db.execute(sql`SELECT 1 FROM lead_capture_forms l JOIN chat_sessions cs ON cs.id = l.id`);',
          errors: [{ messageId: 'rawQueryOnScoped' }],
        },
      ],
    });
  });
});
