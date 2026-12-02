/**
 * eslint-plugin-bobos / no-raw-query-on-scoped-table
 *
 * Blocks raw SQL that names a scoped (non-platform) table. Forces every
 * scoped-table query through Drizzle's typed builders so the
 * `require-tenant-scope` rule can verify filtering. Without this rule
 * a raw `db.execute(sql\`SELECT * FROM clients\`)` would slip past the
 * tenant-isolation check entirely.
 *
 * What gets checked:
 *
 *   1. CallExpression `db.execute(sql\`...\`)` / `tx.execute(sql\`...\`)`
 *   2. Tagged-template `sql\`SELECT … FROM <scoped_table> …\``
 *      (any tag named exactly `sql` — drizzle-orm's raw builder)
 *   3. CallExpression `sql.raw(\`...\`)` / `sql.raw('...')`
 *   4. mysql2-style `pool.query(...)`, `conn.query(...)`,
 *      `pool.execute(...)`, `conn.execute(...)` where the first arg is
 *      a string literal or template literal containing a scoped table.
 *
 * The SQL string is parsed by:
 *   - Joining the static parts of the template (skipping ${} expressions).
 *   - Regex-matching `(FROM|INTO|UPDATE|JOIN|DELETE\s+FROM)\s+\`?<word>\`?`
 *     and looking up `<word>` in scoped-tables.json.
 *   - Reporting if any matched table has a non-platform scope.
 *
 * Platform-scoped tables (positive-listed in scoped-tables.json) are
 * intentionally allowed — `pricing_catalog` / `regulated_industries_registry`
 * etc. are global reference data and don't need tenant filtering.
 *
 * Escape hatch:
 *   `// eslint-disable-next-line bobos/no-raw-query-on-scoped-table`
 *   directly above the call. Pair with a comment explaining why the
 *   typed Drizzle builder won't work for the case at hand. The
 *   require-tenant-scope rule still applies via adminScopedQuery if the
 *   bypass is intentional.
 *
 * File-pattern exemptions live in eslint.config.mjs (migrations, seeds,
 * audit-log/security-alerts/db deploy-script writers).
 */

const { loadScopedTables } = require('../lib/scoped-tables');

const TABLE_REF_RE = /\b(?:FROM|INTO|UPDATE|JOIN|DELETE\s+FROM)\s+`?([a-zA-Z_][a-zA-Z0-9_]*)`?/gi;

const RAW_METHOD_NAMES = new Set(['execute', 'query']);

module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Block raw SQL that names a scoped table. Forces use of Drizzle so tenant filtering can be verified.',
      recommended: true,
    },
    messages: {
      rawQueryOnScoped:
        'Raw SQL targets scoped table `{{table}}` (scope={{scope}}). Use Drizzle typed builders ' +
        'so `bobos/require-tenant-scope` can verify the tenant filter, or wrap in adminScopedQuery() ' +
        'with an explicit reason if the bypass is intentional.',
    },
    schema: [],
  },
  create(context) {
    const { byTable } = loadScopedTables();
    if (byTable.size === 0) return {};

    /**
     * Concatenate the static parts of a TemplateLiteral, replacing each
     * `${...}` slot with a single space so word-boundary regex matches
     * still work across the boundary.
     */
    function flattenTemplate(quasi) {
      if (!quasi || quasi.type !== 'TemplateLiteral') return null;
      return quasi.quasis.map((q) => q.value && q.value.cooked).join(' ');
    }

    /**
     * Pull the raw SQL string out of a node passed to a raw-query
     * call site, or null if it's not extractable.
     */
    function extractSql(node) {
      if (!node) return null;
      if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
      if (node.type === 'TemplateLiteral') return flattenTemplate(node);
      if (node.type === 'TaggedTemplateExpression') {
        // sql`…` — the quasi is what we want
        return flattenTemplate(node.quasi);
      }
      return null;
    }

    function findScopedTablesInSql(sql) {
      if (!sql) return [];
      const found = [];
      let match;
      TABLE_REF_RE.lastIndex = 0;
      while ((match = TABLE_REF_RE.exec(sql)) !== null) {
        const tableName = match[1].toLowerCase();
        const entry = byTable.get(tableName);
        if (entry && entry.scope !== 'platform') {
          found.push(entry);
        }
      }
      return found;
    }

    function reportSqlMatches(node, sql) {
      const matches = findScopedTablesInSql(sql);
      // De-duplicate by table to avoid one node generating N reports
      const seen = new Set();
      for (const entry of matches) {
        if (seen.has(entry.table)) continue;
        seen.add(entry.table);
        context.report({
          node,
          messageId: 'rawQueryOnScoped',
          data: { table: entry.table, scope: entry.scope },
        });
      }
    }

    return {
      // db.execute(...) / tx.execute(...) / pool.query(...) / conn.execute(...) / sql.raw(...)
      'CallExpression[callee.type="MemberExpression"]'(node) {
        const propName =
          node.callee.property && (node.callee.property.name || node.callee.property.value);
        if (!propName) return;

        // sql.raw('…') — drizzle escape hatch
        if (
          propName === 'raw' &&
          node.callee.object &&
          node.callee.object.type === 'Identifier' &&
          node.callee.object.name === 'sql'
        ) {
          const sql = extractSql(node.arguments[0]);
          reportSqlMatches(node, sql);
          return;
        }

        if (!RAW_METHOD_NAMES.has(propName)) return;
        // First arg may be a tagged template (sql`…`), template literal,
        // or string literal. Also handle `db.execute(sql\`…\`)`.
        const first = node.arguments[0];
        const sql = extractSql(first);
        reportSqlMatches(node, sql);
      },

      // Bare tagged-template `sql\`SELECT … FROM … \`` not inside a known
      // raw-method call. Used by drizzle for inline expressions; if the
      // template body names a scoped table, flag it. The .where()-context
      // case (`where(sql\`tenant_id=…\`)` references a scoped table only
      // via column reference, which doesn't match the FROM/JOIN regex —
      // false-positive risk is low.
      TaggedTemplateExpression(node) {
        if (!node.tag || node.tag.type !== 'Identifier' || node.tag.name !== 'sql') return;
        // Skip if this tag is the immediate first argument of a raw-method
        // call — already covered by the CallExpression visitor above.
        const parent = node.parent;
        if (
          parent &&
          parent.type === 'CallExpression' &&
          parent.arguments[0] === node &&
          parent.callee.type === 'MemberExpression'
        ) {
          const propName =
            parent.callee.property && (parent.callee.property.name || parent.callee.property.value);
          if (RAW_METHOD_NAMES.has(propName)) return;
        }
        const sql = flattenTemplate(node.quasi);
        reportSqlMatches(node, sql);
      },
    };
  },
};
