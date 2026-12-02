/**
 * eslint-plugin-bobos
 *
 * Custom rules for the Secure Server monorepo. Three rules:
 *
 *   1. require-tenant-scope         — every Drizzle query against a
 *                                     scoped table must filter by the
 *                                     tenant key (or innerJoin to the
 *                                     declared parent for inherited
 *                                     tables; or be wrapped in
 *                                     adminScopedQuery for admin-context).
 *   2. no-raw-query-on-scoped-table — block raw SQL (db.execute / sql.raw
 *                                     / mysql2.query) that names a scoped
 *                                     table — forces use of Drizzle so
 *                                     the rule above can verify filtering.
 *   3. scoped-tables-in-sync        — fail lint if scoped-tables.json is
 *                                     out of sync with @TenantScoped
 *                                     annotations in source. CI also runs
 *                                     `pnpm db:scoped-tables --check`;
 *                                     this rule fires inline so devs catch
 *                                     it before pushing.
 *
 * All rules read packages/db/scoped-tables.json at lint time; the loader
 * is shared via lib/scoped-tables.js with a process-wide cache.
 */

const requireTenantScope = require('./rules/require-tenant-scope');
const noRawQueryOnScopedTable = require('./rules/no-raw-query-on-scoped-table');
const scopedTablesInSync = require('./rules/scoped-tables-in-sync');

module.exports = {
  meta: {
    name: 'eslint-plugin-bobos',
    version: '0.1.0',
  },
  rules: {
    'require-tenant-scope': requireTenantScope,
    'no-raw-query-on-scoped-table': noRawQueryOnScopedTable,
    'scoped-tables-in-sync': scopedTablesInSync,
  },
};
