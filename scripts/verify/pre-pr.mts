/**
 * scripts/verify/pre-pr.mts — every gate CI runs that works without services,
 * in one command, plus reminders based on what the branch changed.
 *
 * Usage:
 *   pnpm verify:pre-pr            # run after committing (see scoped tables below)
 *   pnpm verify:pre-pr --skip-tests
 *
 * Gates: typecheck · unit tests · lint · format check · scoped-tables in sync.
 * Every gate runs even if an earlier one fails; exits 1 if any failed.
 *
 * Run it AFTER committing: the pre-commit hook reformats staged files, which
 * can move the line numbers scoped-tables.json records.
 */

import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { 'skip-tests': { type: 'boolean', default: false } } });

const PROTECTED = [
  '.github/',
  'packages/db/drizzle/',
  '.husky/',
  'ecosystem.config.js',
  '.htaccess',
  '.gitleaks.toml',
  'scripts/ops/',
];

const GATES: Array<[string, string]> = [
  ['typecheck', 'pnpm typecheck'],
  ['unit tests', 'npx vitest run'],
  ['lint', 'pnpm lint'],
  ['format', 'pnpm format:check'],
  ['scoped tables in sync', 'pnpm exec tsx packages/db/build-scoped-tables.ts --check'],
];

const results: Array<{ name: string; ok: boolean; seconds: number; tail: string }> = [];
for (const [name, cmd] of GATES) {
  if (name === 'unit tests' && values['skip-tests']) continue;
  const started = Date.now();
  process.stdout.write(`… ${name}\n`);
  const res = spawnSync(cmd, { shell: true, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const output = `${res.stdout}${res.stderr}`.trim().split('\n');
  results.push({
    name,
    ok: res.status === 0,
    seconds: Math.round((Date.now() - started) / 1000),
    tail: output.slice(-15).join('\n'),
  });
}

function git(args: string): string {
  return spawnSync(`git ${args}`, { shell: true, encoding: 'utf8' }).stdout.trim();
}

const base = git('merge-base HEAD origin/main');
const changed = git(`diff --name-only ${base}`).split('\n').filter(Boolean);
const dirty = git('status --porcelain').split('\n').filter(Boolean);
const notes: string[] = [];

const touchedProtected = changed.filter((f) => PROTECTED.some((p) => f === p || f.startsWith(p)));
if (touchedProtected.length) {
  notes.push(
    `Protected paths changed (need the maintainer's OK, per AGENTS.md):\n${touchedProtected
      .map((f) => `    ${f}`)
      .join('\n')}`
  );
}
if (changed.some((f) => f.startsWith('packages/db/drizzle/'))) {
  notes.push('A migration changed: run `pnpm verify:migration` before asking to merge.');
}
if (changed.some((f) => f.startsWith('packages/db/src/schema/'))) {
  notes.push('Schema files changed: schema changes need a maintainer conversation first.');
}
if (
  changed.some((f) => f.endsWith('.integration.test.ts')) ||
  changed.some((f) => /packages\/db\/src\/[^/]+\.ts$/.test(f))
) {
  notes.push(
    'DB helpers or integration tests changed: `pnpm verify:integration` runs that CI-only suite.'
  );
}
if (changed.some((f) => /^apps\/web\/(app|lib|components)\//.test(f))) {
  notes.push('Web app changed: `pnpm test:e2e` signs in and opens every admin page locally.');
}
if (dirty.length) {
  notes.push(`${dirty.length} uncommitted change(s): rerun after committing.`);
}

console.info('');
for (const r of results) {
  console.info(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(22)} ${String(r.seconds).padStart(4)}s`);
}
for (const r of results.filter((x) => !x.ok)) {
  console.info(`\n── ${r.name} ──\n${r.tail}`);
}
if (notes.length) console.info(`\nNotes:\n${notes.map((n) => `  • ${n}`).join('\n')}`);
const failed = results.filter((r) => !r.ok).length;
console.info(failed ? `\n${failed} gate(s) failed` : '\nAll gates passed');
process.exit(failed ? 1 : 0);
