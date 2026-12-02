/**
 * Tests for `bobos/scoped-tables-in-sync`.
 *
 * Verifies the inline reminder fires when a schema file's @TenantScoped
 * annotations don't match scoped-tables.json.
 *
 * Strategy: inject a fixture cache, then lint synthetic source as if
 * it were `packages/db/src/schema/<name>.ts`. The rule pivots on the
 * filename, so we pass `filename` to RuleTester to simulate that path.
 */

import { RuleTester } from 'eslint';
import { describe, it, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tsParser = require('@typescript-eslint/parser');
const rule = require('../rules/scoped-tables-in-sync');
const { _setCacheForTest, _resetCache } = require('../lib/scoped-tables');

const tester = new RuleTester({
  languageOptions: {
    parser: tsParser,
    parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
  },
});

describe('scoped-tables-in-sync', () => {
  beforeEach(() => {
    _resetCache();
    _setCacheForTest([
      {
        table: 'foo',
        variable: 'foo',
        scope: 'client',
        file: 'packages/db/src/schema/foo.ts',
        line: 1,
      },
      {
        table: 'bar',
        variable: 'bar',
        scope: 'inherited',
        parent: 'foo',
        file: 'packages/db/src/schema/bar.ts',
        line: 1,
      },
    ]);
  });

  it('runs', () => {
    tester.run('scoped-tables-in-sync', rule, {
      valid: [
        // Annotation matches the fixture entry exactly
        {
          filename: '/abs/path/packages/db/src/schema/foo.ts',
          code: `import { mysqlTable } from 'drizzle-orm/mysql-core';
/**
 * @TenantScoped client
 */
export const foo = mysqlTable('foo', {});`,
        },
        // Annotation matches the inherited fixture entry
        {
          filename: '/abs/path/packages/db/src/schema/bar.ts',
          code: `import { mysqlTable } from 'drizzle-orm/mysql-core';
/**
 * @TenantScoped inherited parent=foo
 */
export const bar = mysqlTable('bar', {});`,
        },
        // Non-schema file — rule is a no-op
        {
          filename: '/abs/path/apps/web/lib/audit-log.ts',
          code: `export const x = 1;`,
        },
        // Schema index.ts — rule is a no-op (no tables declared in barrel)
        {
          filename: '/abs/path/packages/db/src/schema/index.ts',
          code: `export * from './foo';`,
        },
      ],
      invalid: [
        // Wrong scope — fixture says 'client', file claims 'platform'
        {
          filename: '/abs/path/packages/db/src/schema/foo.ts',
          code: `import { mysqlTable } from 'drizzle-orm/mysql-core';
/**
 * @TenantScoped platform
 */
export const foo = mysqlTable('foo', {});`,
          errors: [{ messageId: 'outOfSync' }],
        },
        // Missing @TenantScoped annotation entirely
        {
          filename: '/abs/path/packages/db/src/schema/foo.ts',
          code: `import { mysqlTable } from 'drizzle-orm/mysql-core';
export const foo = mysqlTable('foo', {});`,
          errors: [{ messageId: 'outOfSync' }],
        },
        // Wrong parent for inherited
        {
          filename: '/abs/path/packages/db/src/schema/bar.ts',
          code: `import { mysqlTable } from 'drizzle-orm/mysql-core';
/**
 * @TenantScoped inherited parent=baz
 */
export const bar = mysqlTable('bar', {});`,
          errors: [{ messageId: 'outOfSync' }],
        },
      ],
    });
  });
});
