/**
 * packages/db/src/test-utils/apply-migrations.ts
 *
 * Shared migration helpers for integration tests. Replaces the per-file
 * `applyMigration` + hard-coded migration list that every
 * `*.integration.test.ts` used to carry. That pattern was the root cause
 * of S50 footgun #267: each new migration silently broke any test whose
 * raw-SQL fixtures or assertions referenced columns that the new
 * migration renamed / added / dropped, until each affected test's
 * migration array got updated by hand.
 *
 * Usage — the 99% case:
 *
 *   import { applyAllMigrations } from './test-utils/apply-migrations';
 *   await applyAllMigrations(conn);
 *
 * Usage — the rare case where a test needs to insert seed rows BETWEEN
 * specific migrations (e.g. `pricing-catalog-prices.integration.test.ts`,
 * whose backfill INSERT-SELECT must run against pre-existing rows):
 *
 *   await applyAllMigrations(conn, { filter: (f) => f < '0010_pricing_catalog_prices.sql' });
 *   await insertSeedRows();
 *   await applyAllMigrations(conn, { filter: (f) => f >= '0010_pricing_catalog_prices.sql' });
 *
 * Filenames follow `NNNN_*.sql`, so lexicographic comparison matches
 * migration order.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Connection } from 'mysql2/promise';

declare const __dirname: string;

/** Default `packages/db/drizzle/` directory, resolved relative to this file. */
export const DEFAULT_MIGRATIONS_DIR = path.join(__dirname, '..', '..', 'drizzle');

/**
 * Apply a single migration file in statement-breakpoint chunks. Comment-only
 * lines are stripped so mysql2 doesn't choke on the `-- ...` prelude.
 */
export async function applyMigration(
  conn: Connection,
  migrationsDir: string,
  file: string
): Promise<void> {
  const sqlPath = path.join(migrationsDir, file);
  const sql = fs.readFileSync(sqlPath, 'utf8');
  const blocks = sql.split('--> statement-breakpoint');
  for (const block of blocks) {
    const stripped = block
      .split('\n')
      .filter((line) => !/^\s*--/.test(line))
      .join('\n')
      .trim();
    if (stripped.length === 0) continue;
    await conn.query(stripped);
  }
}

/** Return every `NNNN_*.sql` filename in `migrationsDir`, lexical order. */
export function listAllMigrationFiles(migrationsDir: string = DEFAULT_MIGRATIONS_DIR): string[] {
  return fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
}

export type ApplyAllMigrationsOpts = {
  /** Override the drizzle migrations directory. Defaults to packages/db/drizzle/. */
  migrationsDir?: string;
  /** Restrict to a subset by predicate. Default applies every file. */
  filter?: (file: string) => boolean;
};

/**
 * Apply every migration in `migrationsDir` (filtered by `opts.filter`) in
 * lexical order against `conn`. Surfaces mysql errors verbatim.
 */
export async function applyAllMigrations(
  conn: Connection,
  opts: ApplyAllMigrationsOpts = {}
): Promise<void> {
  const dir = opts.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const all = listAllMigrationFiles(dir);
  const files = opts.filter ? all.filter(opts.filter) : all;
  for (const file of files) {
    await applyMigration(conn, dir, file);
  }
}
