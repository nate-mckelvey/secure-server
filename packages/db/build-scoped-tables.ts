/**
 * packages/db/build-scoped-tables.ts
 *
 * Scans the Drizzle schema files in packages/db/src/schema/ (recursively)
 * for `@TenantScoped` JSDoc annotations and outputs
 * `packages/db/scoped-tables.json` — the canonical list of tables that MUST
 * be filtered by tenant_id in every query.
 *
 * Activated by: P0-30b
 *
 * Usage:
 *   pnpm db:scoped-tables           # writes scoped-tables.json
 *   pnpm db:scoped-tables --check   # exits non-zero if file is out of date
 *
 * The CI pipeline (.github/workflows/ci.yml) runs --check on every PR.
 * The eslint-plugin-bobos `bobos/scoped-tables-in-sync` rule reads this file
 * to know which tables are scoped — if the file is stale, the rule fires.
 *
 * JSDoc annotation conventions (locked v4.9.9; `tenant-root` added P1-50a session 3):
 *   - `@TenantScoped client` — row.tenant_id must match the calling client
 *   - `@TenantScoped prospect` — row.prospect_id-derived tenant
 *   - `@TenantScoped platform` — global table, NO tenant filter (positive listing)
 *   - `@TenantScoped user` — row.user_id-keyed
 *   - `@TenantScoped inherited` — FK derives tenant from parent (must declare parent)
 *   - `@TenantScoped admin-context` — admin-only table, never client-readable
 *   - `@TenantScoped tenant-root` — the row IS the tenant; queries filter by `<var>.id`.
 *     Used by tables that are themselves tenant roots (today: `clients`; future:
 *     any table where `id` IS the tenant identifier). Distinct from `client` (which
 *     filters by `<var>.clientId` against a foreign key) and from `user` (which
 *     accepts a broader row-owner key set including userId / actorUserId / etc.).
 *
 * Required form:
 *   ```
 *   /**
 *    * @TenantScoped client
 *    *\/
 *   export const myTable = mysqlTable('my_table', { ... });
 *   ```
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, relative, join } from 'node:path';
import { glob } from 'glob';

// Where the schema lives; adjust if you reorganize. The script runs from
// EITHER the repo root (CI) or packages/db (`pnpm db:scoped-tables`), so
// detect which and resolve the package dir accordingly.
// Aligns with drizzle.config.ts (`schema: './src/schema/index.ts'`).
const PKG_DIR = existsSync(resolve(process.cwd(), 'src/schema'))
  ? process.cwd()
  : resolve(process.cwd(), 'packages/db');
const SCHEMA_GLOB = join(PKG_DIR, 'src/schema/**/*.ts').replace(/\\/g, '/');
const OUTPUT_FILE = join(PKG_DIR, 'scoped-tables.json');

type ScopeKind =
  | 'client'
  | 'prospect'
  | 'platform'
  | 'user'
  | 'inherited'
  | 'admin-context'
  | 'tenant-root';

interface ScopedTableEntry {
  table: string; // SQL table name (first arg to mysqlTable)
  variable: string; // exported variable name
  scope: ScopeKind;
  parent?: string; // for `inherited` only — parent table name
  file: string; // relative path of declaring file
  line: number; // line of mysqlTable(...) call
}

interface ScopedTablesFile {
  generatedAt: string; // ISO string — diff for review only, NOT a strict check
  schemaVersion: number; // bump if entry shape changes
  entries: ScopedTableEntry[];
}

const SCHEMA_VERSION = 1;

const ANNOTATION_RE =
  /@TenantScoped\s+(client|prospect|platform|user|inherited|admin-context|tenant-root)(?:\s+parent=([a-zA-Z0-9_]+))?/;

// Match `export const <var> = mysqlTable(` — possibly followed on the same
// or a subsequent line by the table-name string literal. Prettier wraps long
// mysqlTable(...) calls onto multiple lines, so the table name may not be
// on the same line as the variable declaration.
const TABLE_DECL_HEAD_RE = /export\s+const\s+(\w+)\s*=\s*mysqlTable\s*\(/;
const TABLE_NAME_RE = /['"`]([a-zA-Z0-9_]+)['"`]/;

// ---------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------

function parseFile(filepath: string): ScopedTableEntry[] {
  const content = readFileSync(filepath, 'utf8');
  const lines = content.split('\n');
  const out: ScopedTableEntry[] = [];

  // Walk file: when we see a JSDoc block ending with */, look at the next
  // non-blank line for a `mysqlTable(` declaration.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (!line.includes('*/')) continue;

    // Walk back to /** to capture the full block
    let blockStart = i;
    while (blockStart >= 0 && !lines[blockStart]?.includes('/**')) {
      blockStart--;
    }
    if (blockStart < 0) continue;
    const block = lines.slice(blockStart, i + 1).join('\n');
    const annoMatch = block.match(ANNOTATION_RE);
    if (!annoMatch) continue;

    const scope = annoMatch[1] as ScopeKind;
    const parent = annoMatch[2];

    // Find the next mysqlTable( declaration
    let j = i + 1;
    while (j < lines.length && lines[j]?.trim() === '') j++;
    if (j >= lines.length) continue;
    const decl = lines[j];
    if (!decl) continue;
    const headMatch = decl.match(TABLE_DECL_HEAD_RE);
    if (!headMatch) {
      // The annotation isn't directly attached to a mysqlTable — error
      throw new Error(
        `[scoped-tables] Annotation @TenantScoped found at ${filepath}:${i + 1} ` +
          `but the next non-blank line is not an export const ... = mysqlTable(...). ` +
          `Got: ${decl.trim()}`
      );
    }
    const variable = headMatch[1];
    // Find the SQL table-name string literal — same line first, then walk
    // forward through any prettier-wrapped lines until we find one.
    let table: string | undefined;
    const sameLineNameMatch = decl
      .slice(headMatch.index! + headMatch[0].length)
      .match(TABLE_NAME_RE);
    if (sameLineNameMatch) {
      table = sameLineNameMatch[1];
    } else {
      for (let k = j + 1; k < Math.min(j + 5, lines.length); k++) {
        const m = lines[k]?.match(TABLE_NAME_RE);
        if (m) {
          table = m[1];
          break;
        }
      }
    }
    if (!variable || !table) {
      throw new Error(
        `[scoped-tables] Could not locate table-name string literal for ` +
          `${variable ?? '<unknown>'} at ${filepath}:${j + 1}`
      );
    }

    if (scope === 'inherited' && !parent) {
      throw new Error(
        `[scoped-tables] @TenantScoped inherited at ${filepath}:${i + 1} ` +
          `requires parent=<table_name> (e.g. \`@TenantScoped inherited parent=clients\`)`
      );
    }

    out.push({
      table,
      variable,
      scope,
      ...(parent ? { parent } : {}),
      // Repo-root-relative (stable regardless of cwd) — consumers (eslint
      // plugin, in-sync test) expect the 'packages/db/src/schema/...' form.
      file: ('packages/db/' + relative(PKG_DIR, filepath).replace(/\\/g, '/')).replace(
        /\/{2,}/g,
        '/'
      ),
      line: j + 1,
    });
  }

  return out;
}

// ---------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------

async function main() {
  const isCheck = process.argv.includes('--check');

  const files = await glob(SCHEMA_GLOB, {
    ignore: ['**/node_modules/**', '**/dist/**'],
  });
  if (files.length === 0) {
    console.error(`[scoped-tables] No schema files matched ${SCHEMA_GLOB}`);
    process.exit(2);
  }

  const allEntries: ScopedTableEntry[] = [];
  for (const f of files.sort()) {
    const entries = parseFile(resolve(f));
    allEntries.push(...entries);
  }

  // Sort deterministically for diff stability
  allEntries.sort((a, b) =>
    a.table === b.table ? a.file.localeCompare(b.file) : a.table.localeCompare(b.table)
  );

  // Validate: no duplicate table names
  const seen = new Set<string>();
  for (const e of allEntries) {
    if (seen.has(e.table)) {
      console.error(
        `[scoped-tables] Duplicate @TenantScoped annotation for table '${e.table}' (${e.file}:${e.line})`
      );
      process.exit(2);
    }
    seen.add(e.table);
  }

  // Validate: every `inherited` parent exists in the file (or is a known external table)
  for (const e of allEntries) {
    if (e.scope === 'inherited' && e.parent) {
      const parentExists = allEntries.some((x) => x.table === e.parent);
      if (!parentExists) {
        console.error(
          `[scoped-tables] '${e.table}' has parent='${e.parent}' but no such scoped table exists`
        );
        process.exit(2);
      }
    }
  }

  const outputObj: ScopedTablesFile = {
    generatedAt: new Date().toISOString(),
    schemaVersion: SCHEMA_VERSION,
    entries: allEntries,
  };

  if (isCheck) {
    if (!existsSync(OUTPUT_FILE)) {
      console.error(
        `[scoped-tables] ${OUTPUT_FILE} does not exist. Run \`pnpm db:scoped-tables\`.`
      );
      process.exit(3);
    }
    const existing = JSON.parse(readFileSync(OUTPUT_FILE, 'utf8')) as ScopedTablesFile;
    // Compare entries only — generatedAt always differs
    const existingJson = JSON.stringify(existing.entries);
    const computedJson = JSON.stringify(allEntries);
    if (existingJson !== computedJson) {
      console.error(
        `[scoped-tables] ${OUTPUT_FILE} is out of sync with the @TenantScoped ` +
          `annotations in source. Run \`pnpm db:scoped-tables\` and commit.`
      );
      process.exit(4);
    }
    if (existing.schemaVersion !== SCHEMA_VERSION) {
      console.error(
        `[scoped-tables] ${OUTPUT_FILE} schemaVersion=${existing.schemaVersion}, ` +
          `expected ${SCHEMA_VERSION}. Run \`pnpm db:scoped-tables\` and commit.`
      );
      process.exit(4);
    }
    console.info(`[scoped-tables] OK — ${allEntries.length} scoped tables (in sync)`);
    return;
  }

  writeFileSync(OUTPUT_FILE, JSON.stringify(outputObj, null, 2) + '\n', 'utf8');
  console.info(`[scoped-tables] Wrote ${OUTPUT_FILE} — ${allEntries.length} scoped tables`);
}

main().catch((err) => {
  console.error('[scoped-tables] FAILED:', err);
  process.exit(1);
});
