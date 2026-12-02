// ESLint v9 flat config for the Secure Server monorepo.
//
// Migrated from .eslintrc.json — ESLint 9 dropped legacy config support.
// Custom plugin `eslint-plugin-bobos` enforces tenant-scope and scoped-table
// safety rules. Implementations of those rules are stubbed at P0-04 and
// land at P0-30c.

import js from '@eslint/js';
import globals from 'globals';
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import bobosPlugin from 'eslint-plugin-bobos';
import prettierConfig from 'eslint-config-prettier';

export default [
  {
    ignores: [
      'node_modules/',
      '**/node_modules/',
      'dist/',
      '**/dist/',
      'build/',
      '**/build/',
      '.next/',
      '**/.next/',
      '**/next-env.d.ts',
      'coverage/',
      '**/coverage/',
      '**/*.config.js',
      '**/*.config.cjs',
      '**/*.config.mjs',
      'packages/eslint-plugin-bobos/**',
      // Claude Code session metadata + nested worktrees. The worktrees
      // contain duplicate copies of every source file; without this ignore
      // eslint scans them as if they were part of the main tree and
      // re-applies (or mis-applies, since their config-relative paths
      // differ) every rule. .claude/ should be gitignored too — see
      // .gitignore.
      '.claude/**',
      // S42 working dir for one-off DevJock recon scripts; never shipped.
      '.tmp-s42/**',
      // Local-only recon scripts (gitignored, see .gitignore); never shipped.
      'scripts/recon/**',
    ],
  },
  js.configs.recommended,
  {
    // Plain-Node operational scripts (scripts/**/*.mjs etc.) — ESM with the
    // full Node global surface (process, console, fetch, URL, ...).
    files: ['**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },
  {
    // CJS configs (ecosystem.config.js and friends). Browser-served assets
    // (public/ service workers) keep their previous no-globals treatment.
    files: ['**/*.js', '**/*.cjs'],
    ignores: ['**/public/**'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
      },
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
      bobos: bobosPlugin,
    },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': ['warn', { allow: ['warn', 'error', 'info'] }],
      'no-debugger': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'prefer-const': 'error',
      'no-var': 'error',

      'bobos/require-tenant-scope': 'error',
      'bobos/no-raw-query-on-scoped-table': 'error',
      'bobos/scoped-tables-in-sync': 'error',
    },
  },
  {
    files: ['**/*.test.ts', '**/*.test.tsx', '**/test/**', '**/tests/**'],
    rules: {
      'bobos/require-tenant-scope': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    // Integration tests exercise DB-level behavior (triggers, FK constraints,
    // backfill SQL) that requires raw SQL by definition; the no-raw-query rule
    // is off here. require-tenant-scope is already off via the broader
    // *.test.ts block above.
    //
    // S111 — extended pattern to also cover the shared test-utils modules
    // (apps/web/test-utils/, apps/worker/test-utils/) where fixture-helper
    // raw INSERTs live. These helpers are imported only by *.integration
    // .test.ts files; the rule is moot for non-test consumers because
    // there are none.
    files: [
      '**/*.integration.test.ts',
      'apps/web/test-utils/**',
      'apps/worker/test-utils/**',
      'packages/db/src/test-utils/**',
    ],
    rules: {
      'bobos/no-raw-query-on-scoped-table': 'off',
    },
  },
  {
    // Drizzle-generated migration SQL + seed modules. These intentionally
    // operate without tenant filters at the DB layer.
    files: ['packages/db/drizzle/**', 'packages/db/seed/**'],
    rules: {
      'bobos/require-tenant-scope': 'off',
      'bobos/no-raw-query-on-scoped-table': 'off',
    },
  },
  {
    // DB infra scripts at the top of `packages/db/`. They open their own
    // short-lived connection (NOT the runtime `db` Proxy) and run deploy-
    // time migrations, seeds, and one-off resets. Tenant isolation isn't
    // applicable — these run as the deploy operator, not as a tenant.
    files: [
      'packages/db/seed.ts',
      'packages/db/migrate.ts',
      'packages/db/reset.ts',
      'packages/db/e2e-provision.ts',
    ],
    rules: {
      'bobos/require-tenant-scope': 'off',
      'bobos/no-raw-query-on-scoped-table': 'off',
    },
  },
  {
    // Infra writers for admin-context tables. These files ARE the canonical
    // writers for `audit_log` / `security_events`. Wrapping them in
    // adminScopedQuery would create a circular meta — the wrapper writes
    // to audit_log and audit-log.ts is what writes to audit_log. The
    // require-tenant-scope rule is off here; these files own that layer
    // and have file-level review for correctness.
    files: ['apps/web/lib/audit-log.ts', 'apps/web/lib/security-alerts.ts'],
    rules: {
      'bobos/require-tenant-scope': 'off',
    },
  },
  prettierConfig,
];
