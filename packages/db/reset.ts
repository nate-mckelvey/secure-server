/**
 * packages/db/reset.ts
 *
 * DROP + CREATE the dev database. NEVER runs against staging or production.
 *
 * Refuses to run if DATABASE_URL points at anything other than localhost
 * or 127.0.0.1.
 */

import 'dotenv/config';
import mysql from 'mysql2/promise';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('reset: DATABASE_URL not set');
    process.exit(2);
  }

  // Safety gate: localhost only
  const parsed = new URL(url);
  const host = parsed.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1') {
    console.error(
      `reset: REFUSING to reset DB on non-local host '${host}'. ` +
        `This script only runs against localhost / 127.0.0.1.`
    );
    process.exit(3);
  }

  // Extra safety: env name check
  if (process.env.NODE_ENV === 'production') {
    console.error('reset: REFUSING to run with NODE_ENV=production');
    process.exit(3);
  }

  const dbName = parsed.pathname.replace(/^\//, '');
  if (!dbName) {
    console.error('reset: could not parse db name from DATABASE_URL');
    process.exit(2);
  }

  // Connect without a database, then DROP + CREATE
  const adminUrl = `${parsed.protocol}//${parsed.username}:${parsed.password}@${parsed.host}/`;
  const conn = await mysql.createConnection(adminUrl);

  console.warn(`reset: DROP DATABASE IF EXISTS \`${dbName}\``);
  await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
  console.warn(`reset: CREATE DATABASE \`${dbName}\``);
  await conn.query(
    `CREATE DATABASE \`${dbName}\` ` + `CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
  );

  console.info('reset: OK. Run `pnpm db:migrate` to apply schema.');
  await conn.end();
}

main().catch((err) => {
  console.error('reset: FAILED', err);
  process.exit(1);
});
