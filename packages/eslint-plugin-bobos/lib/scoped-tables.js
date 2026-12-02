/**
 * packages/eslint-plugin-bobos/lib/scoped-tables.js
 *
 * Shared loader for `packages/db/scoped-tables.json`. Cached for the
 * lifetime of the eslint process — the file only changes when a schema
 * file does, and the user re-runs `pnpm db:scoped-tables` between edits.
 *
 * The loader walks up from the rule file looking for the canonical
 * `packages/db/scoped-tables.json`. Falls back to a path relative to
 * `process.cwd()`, which is the monorepo root when invoked via `pnpm lint`.
 */

const fs = require('node:fs');
const path = require('node:path');

let _cache = null;

function findScopedTablesFile() {
  // 1. Look up from this file: packages/eslint-plugin-bobos/lib → packages/db
  const sibling = path.resolve(__dirname, '..', '..', 'db', 'scoped-tables.json');
  if (fs.existsSync(sibling)) return sibling;

  // 2. Walk up from cwd looking for packages/db/scoped-tables.json
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'packages', 'db', 'scoped-tables.json');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return null;
}

function loadScopedTables() {
  if (_cache) return _cache;

  const file = findScopedTablesFile();
  if (!file) {
    // Return an empty index — rules become no-ops when the JSON is missing.
    // The CI gate (`pnpm db:scoped-tables --check`) is the authoritative
    // out-of-sync trip; rules are a fast inline reminder, not a hard gate.
    _cache = {
      file: null,
      raw: { generatedAt: '', schemaVersion: 0, entries: [] },
      byVariable: new Map(),
      byTable: new Map(),
      tableToVariable: new Map(),
    };
    return _cache;
  }

  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const byVariable = new Map();
  const byTable = new Map();
  const tableToVariable = new Map();
  for (const entry of raw.entries) {
    byVariable.set(entry.variable, entry);
    byTable.set(entry.table, entry);
    tableToVariable.set(entry.table, entry.variable);
  }

  _cache = { file, raw, byVariable, byTable, tableToVariable };
  return _cache;
}

/** Reset the cache. Used by tests so each test sees a fresh load. */
function _resetCache() {
  _cache = null;
}

/**
 * Inject a fixture set of entries for tests. The shape matches the
 * `entries` array in scoped-tables.json: `{ table, variable, scope,
 * parent? }`. Subsequent loadScopedTables() calls return this fixture
 * until _resetCache() is called.
 */
function _setCacheForTest(entries) {
  const byVariable = new Map();
  const byTable = new Map();
  const tableToVariable = new Map();
  for (const entry of entries) {
    byVariable.set(entry.variable, entry);
    byTable.set(entry.table, entry);
    tableToVariable.set(entry.table, entry.variable);
  }
  _cache = {
    file: '<fixture>',
    raw: { generatedAt: '<fixture>', schemaVersion: 1, entries },
    byVariable,
    byTable,
    tableToVariable,
  };
}

module.exports = { loadScopedTables, findScopedTablesFile, _resetCache, _setCacheForTest };
