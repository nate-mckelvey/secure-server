/**
 * packages/db/seed.ts
 *
 * Run all reference / catalog seed modules against DATABASE_URL.
 * Invoked by:
 *   - `pnpm db:seed` (manual)
 *   - GitHub Actions deploy workflows (production), gated by SEED_PRESENT
 *
 * Seed modules are idempotent (INSERT ... ON DUPLICATE KEY UPDATE) so
 * re-running on every deploy is safe. The orchestrator opens its own
 * short-lived connection (same pattern as migrate.ts / reset.ts) — it
 * MUST NOT use the runtime db client, otherwise the deploy workflow
 * would hang.
 *
 * After all modules run, a single `admin.seed` row is written to
 * `audit_log` summarizing what was seeded. The audit row is written
 * directly here (NOT via apps/web/lib/audit-log.ts, which is a
 * runtime-app-only module).
 *
 * Adding a new seed module:
 *   1. Add a file under `seed/`, exporting a function with signature
 *      `(db: MySql2Database) => Promise<{ table: string; attempted: number }>`
 *   2. Import and call it from `MODULES` below.
 */

import 'dotenv/config';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';

import { auditLog } from './src/schema/audit_log';
import { seedInitialUsers } from './seed/0000_initial_users';
import { seedClientTenant } from './seed/0001_client_tenant';
import { seedDepartments } from './seed/0002_departments';

type SeedResult = { table: string; attempted: number };
type SeedModule = {
  name: string;
  run: (db: ReturnType<typeof drizzle>) => Promise<SeedResult>;
};

// Per-client reference-data seed modules live under `seed/`.
const MODULES: SeedModule[] = [
  // Initial portal users from client.config.json users[]; idempotent.
  { name: '0000_initial_users', run: seedInitialUsers },
  // The single tenant row (client_connections root) from client.config.json.
  { name: '0001_client_tenant', run: seedClientTenant },
  // Operations / Accounting / Sales / Compliance departments (insert-only).
  { name: '0002_departments', run: seedDepartments },
];

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('seed: DATABASE_URL not set');
    process.exit(2);
  }

  console.info('seed: connecting');
  const conn = await mysql.createConnection(url);
  const db = drizzle(conn);

  const results: SeedResult[] = [];
  for (const mod of MODULES) {
    console.info(`seed: running ${mod.name}`);
    const result = await mod.run(db);
    console.info(`seed: ${mod.name} OK — table=${result.table} attempted=${result.attempted}`);
    results.push(result);
  }

  console.info('seed: writing admin.seed audit row');
  await db.insert(auditLog).values({
    actionType: 'admin.seed',
    payloadJson: {
      modules: results.map((r) => ({ table: r.table, attempted: r.attempted })),
      gitSha: process.env.GIT_SHA ?? null,
      environment: process.env.NODE_ENV ?? 'development',
    },
    createdAt: new Date(),
  });

  console.info('seed: OK');
  await conn.end();
}

main().catch((err) => {
  console.error('seed: FAILED', err);
  process.exit(1);
});
