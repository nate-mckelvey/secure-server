/**
 * eslint-plugin-bobos / scoped-tables-in-sync
 *
 * Inline reminder rule: fails on a `packages/db/src/schema/*.ts` file
 * if the @TenantScoped annotations in that file don't match the
 * corresponding entries in `packages/db/scoped-tables.json`.
 *
 * The CLI script `pnpm db:scoped-tables --check` (run in CI via
 * .github/workflows/ci.yml) is the authoritative gate. This rule fires
 * inline so contributors catch the drift before pushing — no waiting on
 * CI to discover a stale JSON.
 *
 * Behavior:
 *   - Activates only on files matching `packages/db/src/schema/*.ts`
 *     (and skips index.ts, which has no tables).
 *   - Parses @TenantScoped JSDoc annotations + the next `mysqlTable(...)`
 *     declaration with the same regex shape used by build-scoped-tables.ts
 *     so the two stay in lockstep.
 *   - Compares the file's findings against entries in scoped-tables.json
 *     where `entry.file` matches the linted file's path.
 *   - On any mismatch (missing annotation, wrong scope, wrong parent),
 *     reports a single error pointing at the file and the fix command.
 */

const { loadScopedTables } = require('../lib/scoped-tables');

const ANNOTATION_RE =
  /@TenantScoped\s+(client|prospect|platform|user|inherited|admin-context|tenant-root)(?:\s+parent=([a-zA-Z0-9_]+))?/;
const TABLE_DECL_HEAD_RE = /export\s+const\s+(\w+)\s*=\s*mysqlTable\s*\(/;
const TABLE_NAME_RE = /['"`]([a-zA-Z0-9_]+)['"`]/;

function parseFileAnnotations(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.includes('*/')) continue;

    let blockStart = i;
    while (blockStart >= 0 && !lines[blockStart].includes('/**')) blockStart--;
    if (blockStart < 0) continue;
    const block = lines.slice(blockStart, i + 1).join('\n');
    const annoMatch = block.match(ANNOTATION_RE);
    if (!annoMatch) continue;
    const scope = annoMatch[1];
    const parent = annoMatch[2] || null;

    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    if (j >= lines.length) continue;
    const decl = lines[j];
    const headMatch = decl.match(TABLE_DECL_HEAD_RE);
    if (!headMatch) continue;
    const variable = headMatch[1];

    let table = null;
    const sameLineNameMatch = decl
      .slice(headMatch.index + headMatch[0].length)
      .match(TABLE_NAME_RE);
    if (sameLineNameMatch) {
      table = sameLineNameMatch[1];
    } else {
      for (let k = j + 1; k < Math.min(j + 5, lines.length); k++) {
        const m = lines[k] && lines[k].match(TABLE_NAME_RE);
        if (m) {
          table = m[1];
          break;
        }
      }
    }
    if (!table) continue;

    out.push({ table, variable, scope, parent });
  }
  return out;
}

function normalizeForCompare(entry) {
  return {
    table: entry.table,
    variable: entry.variable,
    scope: entry.scope,
    parent: entry.parent || null,
  };
}

module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Verify scoped-tables.json matches @TenantScoped annotations in schema files',
      recommended: true,
    },
    messages: {
      outOfSync:
        'scoped-tables.json is out of sync with @TenantScoped annotations in this file. ' +
        'Run `pnpm db:scoped-tables` and commit the regenerated JSON.',
      missingFile:
        'scoped-tables.json is missing. Run `pnpm db:scoped-tables` to generate it and commit.',
    },
    schema: [],
  },
  create(context) {
    const filename = (context.filename || context.getFilename() || '').replace(/\\/g, '/');
    const isSchemaFile =
      /\/packages\/db\/src\/schema\/[^/]+\.ts$/.test(filename) && !filename.endsWith('/index.ts');
    if (!isSchemaFile) return {};

    const cache = loadScopedTables();
    if (!cache.file) {
      return {
        Program(node) {
          context.report({ node, messageId: 'missingFile' });
        },
      };
    }

    return {
      Program(node) {
        const sourceCode = context.sourceCode || context.getSourceCode();
        const text = sourceCode.getText();
        const found = parseFileAnnotations(text).map(normalizeForCompare);

        // Match expected entries by file suffix — `entry.file` is monorepo-
        // relative (e.g. `packages/db/src/schema/users.ts`). The lint
        // context's filename is absolute. Compare via endsWith, normalizing
        // path separators.
        const expected = cache.raw.entries
          .filter((e) => filename.endsWith('/' + e.file.replace(/\\/g, '/')))
          .map(normalizeForCompare)
          .sort((a, b) => a.table.localeCompare(b.table));

        const foundSorted = [...found].sort((a, b) => a.table.localeCompare(b.table));

        if (JSON.stringify(expected) !== JSON.stringify(foundSorted)) {
          context.report({ node, messageId: 'outOfSync' });
        }
      },
    };
  },
};
