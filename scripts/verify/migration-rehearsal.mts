/**
 * scripts/verify/migration-rehearsal.mts — rehearse the newest migration in a
 * throwaway MySQL container before it reaches production.
 *
 * Usage:
 *   pnpm verify:migration                         # rehearse the newest migration
 *   pnpm verify:migration --seed rows.sql         # load rows first (e.g. data the
 *                                                 # migration must handle)
 *   pnpm verify:migration --seed rows.sql --expect-fail
 *                                                 # the migration must refuse
 *   pnpm verify:migration --keep                  # leave the container running
 *
 *   1. start mysql:<--image> (default 8.4.9, the production version) on a
 *      spare port, with the same server flags as docker-compose.yml;
 *   2. migrate up to the migration BEFORE the newest one;
 *   3. load --seed SQL, if given;
 *   4. apply the newest migration through the real runner (packages/db/
 *      migrate.ts) and report what it changed (columns + indexes, by table);
 *   5. run the newest migration's statements a second time (idempotency).
 *
 * Nothing outside the throwaway container is touched.
 */

import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const { values } = parseArgs({
  options: {
    image: { type: 'string', default: 'mysql:8.4.9' },
    port: { type: 'string', default: '33999' },
    seed: { type: 'string' },
    'expect-fail': { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
  },
});

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const DB_PKG = join(REPO, 'packages', 'db');
const DRIZZLE = join(DB_PKG, 'drizzle');
const CONTAINER = 'client-migration-rehearsal';
const DATABASE = 'rehearsal';
const URL_ = `mysql://root@127.0.0.1:${values.port}/${DATABASE}`;

interface Journal {
  entries: Array<{ idx: number; tag: string }>;
}

function sh(cmd: string, args: string[], opts: { input?: string; quiet?: boolean } = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    input: opts.input,
    shell: process.platform === 'win32' && cmd === 'pnpm',
  });
  if (!opts.quiet && res.stderr?.trim()) console.error(res.stderr.trim());
  return res;
}

function mysqlExec(sql: string) {
  return sh('docker', ['exec', '-i', CONTAINER, 'mysql', '-uroot', '-N', DATABASE], {
    input: sql,
    quiet: true,
  });
}

function runMigrator(cwd: string): { ok: boolean; output: string } {
  const res = spawnSync(join(DB_PKG, 'node_modules', '.bin', 'tsx'), [join(DB_PKG, 'migrate.ts')], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: URL_ },
    shell: process.platform === 'win32',
  });
  return { ok: res.status === 0, output: `${res.stdout}${res.stderr}` };
}

const SNAPSHOT_SQL = `
SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME, ' ', COLUMN_TYPE,
              IF(IS_NULLABLE = 'NO', ' NOT NULL', ''),
              IFNULL(CONCAT(' DEFAULT ', COLUMN_DEFAULT), ''))
  FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
UNION ALL
SELECT CONCAT(TABLE_NAME, ' index ', INDEX_NAME, IF(NON_UNIQUE = 0, ' UNIQUE', ''),
              ' (', GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX), ')')
  FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
 GROUP BY TABLE_NAME, INDEX_NAME, NON_UNIQUE
UNION ALL
SELECT CONCAT(TABLE_NAME, ' table') FROM information_schema.TABLES
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME <> '__drizzle_migrations';`;

function snapshot(): Set<string> {
  return new Set(mysqlExec(SNAPSHOT_SQL).stdout.split('\n').filter(Boolean));
}

function migrationsApplied(): number {
  return Number(mysqlExec('SELECT COUNT(*) FROM __drizzle_migrations;').stdout.trim() || 0);
}

function step(label: string, ok: boolean, detail = ''): boolean {
  console.info(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `\n${detail}` : ''}`);
  return ok;
}

const journal = JSON.parse(readFileSync(join(DRIZZLE, 'meta', '_journal.json'), 'utf8')) as Journal;
const newest = journal.entries.at(-1)!;
console.info(`Rehearsing ${newest.tag} on ${values.image}\n`);

sh('docker', ['rm', '-f', CONTAINER], { quiet: true });
const started = sh('docker', [
  'run',
  '--rm',
  '-d',
  '--name',
  CONTAINER,
  '-e',
  'MYSQL_ALLOW_EMPTY_PASSWORD=yes',
  '-e',
  `MYSQL_DATABASE=${DATABASE}`,
  '-p',
  `127.0.0.1:${values.port}:3306`,
  values.image!,
  '--character-set-server=utf8mb4',
  '--collation-server=utf8mb4_unicode_ci',
  '--log-bin-trust-function-creators=1',
]);
if (started.status !== 0) process.exit(2);

let passed = true;
const work = mkdtempSync(join(tmpdir(), 'client-rehearsal-'));
try {
  for (let i = 0; i < 60 && mysqlExec('SELECT 1;').status !== 0; i++) {
    await new Promise((r) => setTimeout(r, 2000));
  }

  // Up to (not including) the newest migration, from a trimmed copy.
  cpSync(DRIZZLE, join(work, 'drizzle'), { recursive: true });
  rmSync(join(work, 'drizzle', `${newest.tag}.sql`));
  const trimmed: Journal = { ...journal, entries: journal.entries.slice(0, -1) };
  writeFileSync(join(work, 'drizzle', 'meta', '_journal.json'), JSON.stringify(trimmed, null, 2));
  const before = runMigrator(work);
  passed &&= step(
    `migrate to ${trimmed.entries.at(-1)!.tag}`,
    before.ok,
    before.ok ? '' : before.output
  );

  if (values.seed) {
    const seeded = mysqlExec(readFileSync(resolve(values.seed), 'utf8'));
    passed &&= step(`load ${values.seed}`, seeded.status === 0, seeded.stderr.trim());
  }

  const schemaBefore = snapshot();
  const appliedBefore = migrationsApplied();
  const after = runMigrator(DB_PKG);
  const schemaAfter = snapshot();

  if (values['expect-fail']) {
    const unchanged =
      [...schemaBefore].every((l) => schemaAfter.has(l)) && schemaBefore.size === schemaAfter.size;
    passed &&= step(
      `${newest.tag} refused`,
      !after.ok,
      after.output
        .split('\n')
        .filter((l) => /FAILED|Error|sqlMessage/.test(l))
        .slice(0, 2)
        .join('\n')
    );
    passed &&= step('schema unchanged', unchanged);
    passed &&= step('migration not recorded', migrationsApplied() === appliedBefore);
  } else {
    passed &&= step(`apply ${newest.tag}`, after.ok, after.ok ? '' : after.output);
    const removed = [...schemaBefore].filter((l) => !schemaAfter.has(l)).sort();
    const added = [...schemaAfter].filter((l) => !schemaBefore.has(l)).sort();
    console.info(
      `\nSchema change:\n${[...removed.map((l) => `  - ${l}`), ...added.map((l) => `  + ${l}`)].join('\n') || '  (none)'}\n`
    );

    const statements = readFileSync(join(DRIZZLE, `${newest.tag}.sql`), 'utf8')
      .split('--> statement-breakpoint')
      .map((s) => `${s.trim().replace(/;$/, '')};`)
      .join('\n');
    const rerun = mysqlExec(statements);
    const stable = snapshot();
    passed &&= step(
      'second run of the same statements succeeds',
      rerun.status === 0,
      rerun.stderr.trim()
    );
    passed &&= step(
      'second run changes nothing',
      stable.size === schemaAfter.size && [...stable].every((l) => schemaAfter.has(l))
    );
  }
} finally {
  rmSync(work, { recursive: true, force: true });
  if (values.keep) {
    console.info(
      `\nContainer kept: ${CONTAINER} (mysql://root@127.0.0.1:${values.port}/${DATABASE})`
    );
  } else {
    sh('docker', ['rm', '-f', CONTAINER], { quiet: true });
  }
}

console.info(passed ? '\nRehearsal passed' : '\nRehearsal FAILED');
process.exit(passed ? 0 : 1);
