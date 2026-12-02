/**
 * packages/db/src/test-utils/setup-integration-test-db.ts
 *
 * S111 — shared throwaway-MySQL-DB harness for application-layer
 * integration tests in `apps/web` (Server Actions) and `apps/worker`
 * (BullMQ job processors).
 *
 * Mirrors the per-file throwaway-DB convention from the existing 21
 * `packages/db/src/*.integration.test.ts` files (which use raw mysql2
 * connections and never touch `@client/db`'s `db` Proxy), but adds the
 * key plumbing for application-layer tests:
 *
 *   1. Rewrites `process.env.DATABASE_URL` to point at the freshly-created
 *      throwaway database (with root credentials, since throwaway DBs have
 *      no `client` user GRANT chain).
 *   2. Calls `__resetDbForTests()` so the next `db.<method>()` call from
 *      the action / worker processor under test re-initializes the lazy
 *      drizzle pool against the NEW DATABASE_URL.
 *
 * Why this lives in packages/db: both apps/web and apps/worker consume
 * `@client/db` and need identical DB-setup primitives. Colocating with
 * `apply-migrations.ts` avoids cross-workspace test-utility imports
 * (apps/worker pulling from apps/web/test-utils/ would create a workspace
 * dep edge that doesn't appear in apps/worker's package.json).
 *
 * App-specific fixture helpers (Server Action: insertSyntheticFounder,
 * insertSyntheticClient, etc.; worker: BullMQ-Job builders if needed)
 * live in their respective `apps/{web,worker}/test-utils/` modules to
 * keep this primitive focused on the DB-lifecycle concern.
 */

import * as path from 'node:path';

import mysql from 'mysql2/promise';

import { __resetDbForTests } from '../index';

import { applyAllMigrations } from './apply-migrations';

declare const __filename: string;

/**
 * Path to `packages/db/drizzle/` resolved from this harness file. Lets
 * `applyAllMigrations` find the migration files without depending on the
 * test runner's CWD. Vitest (used in both ESM apps/web + CJS apps/worker
 * + CJS packages/db test runs) always exposes `__filename` via its
 * tsx-based compat layer, so we can use it without an import.meta
 * fallback — that fallback would break typecheck under tsconfigs with
 * `"module": "CommonJS"` (apps/scheduler, apps/worker).
 */
const MIGRATIONS_DIR = path.resolve(path.dirname(__filename), '..', '..', 'drizzle');

/**
 * Re-export the mysql2 Connection type from `@client/db` so apps/web and
 * apps/worker test files can type their harness `conn` parameters
 * without taking a direct dependency on the `mysql2` package (only
 * `@client/db` lists mysql2 in its package.json dependencies).
 */
export type Connection = mysql.Connection;

export interface IntegrationTestDb {
  /**
   * Raw mysql2 connection to the throwaway database. Use for fixture
   * setup + assertions. Held separate from `@client/db`'s `db` Proxy
   * (which the system under test owns).
   */
  conn: Connection;
  /**
   * Admin connection used to CREATE / DROP the throwaway database. Held
   * open across the test file so cleanup can DROP at afterAll.
   */
  adminConn: Connection;
  /** Name of the throwaway database. Useful for diagnostic logging. */
  dbName: string;
  /**
   * Cleanup hook. Call from `afterAll`. Closes the conn, drops the DB,
   * closes the admin conn, and re-resets the `@client/db` singleton so the
   * NEXT test file's `setupIntegrationTestDb` call starts from a clean
   * state.
   */
  cleanup: () => Promise<void>;
}

/**
 * Set up a throwaway MySQL database for an application-layer integration
 * test file. Provision order:
 *
 *   1. Connect to MySQL as root using DATABASE_URL host:port + the root
 *      credentials (env vars INTEGRATION_TEST_ROOT_USER /
 *      INTEGRATION_TEST_ROOT_PASSWORD / MYSQL_ROOT_PASSWORD with
 *      fallbacks matching the existing 21 integration tests).
 *   2. DROP IF EXISTS + CREATE the throwaway DB with utf8mb4_unicode_ci.
 *   3. Connect to the throwaway DB and apply all migrations.
 *   4. Rewrite `process.env.DATABASE_URL` to point at the throwaway DB
 *      (with root credentials).
 *   5. Call `__resetDbForTests()` so the next `db.<method>()` call
 *      re-initializes the lazy pool against the NEW DATABASE_URL.
 *
 * Local invocation:
 *
 *   DATABASE_URL=mysql://client:client@127.0.0.1:3308/client_dev \
 *   MYSQL_ROOT_PASSWORD=client_root_dev \
 *   pnpm test:integration
 *
 * In CI (.github/workflows/ci.yml integration-tests job at S109), the
 * MySQL 8.0.40 service container exposes root with password `rootpass`;
 * the job sets MYSQL_ROOT_PASSWORD=rootpass at job env.
 *
 * @param filePrefix Short identifier for the calling test file
 *                   (e.g. `'admin-clients-close'` or
 *                   `'gdpr-erasure-processor'`). Embedded in the
 *                   throwaway DB name for diagnostic readability.
 */
export async function setupIntegrationTestDb(filePrefix: string): Promise<IntegrationTestDb> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'setup-integration-test-db: DATABASE_URL not set. ' +
        'Set to mysql://client:client@127.0.0.1:3308/client_dev (or the CI shape) ' +
        'and re-run `pnpm test:integration`.'
    );
  }

  const parsed = new URL(url);
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error(
      `setup-integration-test-db: REFUSING to run against non-local host '${parsed.hostname}'. ` +
        `This harness creates + drops throwaway databases; only localhost is allowed.`
    );
  }

  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : 3306;
  const rootUser = process.env.INTEGRATION_TEST_ROOT_USER ?? 'root';
  const rootPassword =
    process.env.INTEGRATION_TEST_ROOT_PASSWORD ??
    process.env.MYSQL_ROOT_PASSWORD ??
    'client_root_dev';

  const adminConn = await mysql.createConnection({
    host,
    port,
    user: rootUser,
    password: rootPassword,
    multipleStatements: true,
    // Pin to UTC to match the @client/db runtime pool (timezone: 'Z').
    // Without this, mysql2 serializes/parses DATETIME values using the
    // machine-local timezone, so fixture-written JS Dates and action-written
    // NOW(3) values skew by the local UTC offset when read back.
    timezone: 'Z',
  });

  const dbName = `client_s111_${filePrefix}_${Date.now()}`;
  await adminConn.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
  await adminConn.query(
    `CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
  );

  const conn = await mysql.createConnection({
    host,
    port,
    user: rootUser,
    password: rootPassword,
    database: dbName,
    multipleStatements: true,
    // Pin to UTC to match the @client/db runtime pool (timezone: 'Z') so
    // fixture writes and assertion reads through this raw connection agree
    // with what the system under test sees. See adminConn note above.
    timezone: 'Z',
  });

  await applyAllMigrations(conn, { migrationsDir: MIGRATIONS_DIR });

  // Point @client/db at the throwaway DB. Use root creds because the
  // throwaway DB has no `client` user GRANT chain.
  const newUrl = `mysql://${encodeURIComponent(rootUser)}:${encodeURIComponent(
    rootPassword
  )}@${host}:${port}/${dbName}`;
  process.env.DATABASE_URL = newUrl;
  __resetDbForTests();

  return {
    conn,
    adminConn,
    dbName,
    cleanup: async () => {
      try {
        await conn.end();
      } catch {
        // best-effort — already-closed conn surfaces a benign error
      }
      try {
        await adminConn.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
      } catch {
        // best-effort
      }
      try {
        await adminConn.end();
      } catch {
        // best-effort
      }
      // Reset again so the NEXT file's harness setup starts clean.
      __resetDbForTests();
    },
  };
}
