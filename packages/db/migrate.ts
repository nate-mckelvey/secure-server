/**
 * packages/db/migrate.ts
 *
 * Run pending Drizzle migrations against DATABASE_URL.
 * Invoked by:
 *   - `pnpm db:migrate` (manual)
 *   - GitHub Actions deploy workflows (staging + production)
 *
 * NOTE: this script must NOT use the runtime db client — it creates its
 * own short-lived connection and exits. Otherwise the deploy workflow
 * would hang.
 */

import 'dotenv/config';
import { drizzle } from 'drizzle-orm/mysql2';
import { migrate } from 'drizzle-orm/mysql2/migrator';
import mysql from 'mysql2/promise';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('migrate: DATABASE_URL not set');
    process.exit(2);
  }

  console.info('migrate: connecting');
  const conn = await mysql.createConnection(url);
  const db = drizzle(conn);

  console.info('migrate: applying migrations from drizzle/');
  await migrate(db, { migrationsFolder: 'drizzle' });

  console.info('migrate: OK');
  await conn.end();
}

main().catch((err) => {
  console.error('migrate: FAILED', err);
  process.exit(1);
});
