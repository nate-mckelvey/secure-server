/**
 * S139 Path BP — integration tests for the audit_log.created_at server-side
 * default fix (closes carry-NEW-S138-audit-log-admin-trigger-createdat-
 * default-bug). Verifies migration 0037_audit_log_created_at_default_now.sql
 * actually changes the column default at the MySQL level and that INSERTs
 * which omit `createdAt` get stamped at INSERT time rather than at JS module
 * load time.
 *
 * Mirrors `pricing-catalog-custom-project-seed.integration.test.ts` DB
 * lifecycle (fresh test DB, applyAllMigrations, then exercise). Separate
 * TEST_DB_NAME suffix so parallel test files don't collide.
 *
 * Test plan:
 *   1. INFORMATION_SCHEMA reports the audit_log.created_at column default as
 *      `CURRENT_TIMESTAMP(3)` after migrations apply — not the 1970 sentinel.
 *   2. INSERTing a row WITHOUT explicit createdAt via raw SQL stamps the
 *      row's created_at at INSERT time (within ~2s of NOW(), NOT 1970-01-01).
 *   3. INSERTing a row WITH explicit createdAt honors the supplied value
 *      (server-side default does not override explicit values).
 *   4. The audit_log_target_created_covering_idx index exists post-migration
 *      0038 — covers a sibling concern (carry-NEW-S101) but verifying both
 *      migrations applied keeps the test surface for the S139 cluster
 *      contiguous in CI.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mysql from 'mysql2/promise';

import { applyAllMigrations } from './test-utils/apply-migrations';

const TEST_DB_NAME = `client_s139_audit_log_created_at_default_test_${Date.now()}`;

let conn: mysql.Connection;
let adminConn: mysql.Connection;

beforeAll(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'audit-log-created-at-default.integration.test: DATABASE_URL not set. ' +
        'Set it to the dev container URL (mysql://client:client@127.0.0.1:3306/client_dev) ' +
        'and re-run `pnpm test:integration`.'
    );
  }

  const parsed = new URL(url);
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error(
      `audit-log-created-at-default.integration.test: REFUSING to run against non-local host '${parsed.hostname}'.`
    );
  }

  const rootUser = process.env.INTEGRATION_TEST_ROOT_USER ?? 'root';
  const rootPassword =
    process.env.INTEGRATION_TEST_ROOT_PASSWORD ??
    process.env.MYSQL_ROOT_PASSWORD ??
    'client_root_dev';

  adminConn = await mysql.createConnection({
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 3306,
    user: rootUser,
    password: rootPassword,
    multipleStatements: true,
  });

  await adminConn.query(`DROP DATABASE IF EXISTS \`${TEST_DB_NAME}\``);
  await adminConn.query(
    `CREATE DATABASE \`${TEST_DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
  );

  conn = await mysql.createConnection({
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 3306,
    user: rootUser,
    password: rootPassword,
    database: TEST_DB_NAME,
    multipleStatements: true,
  });

  await applyAllMigrations(conn);
}, 60_000);

afterAll(async () => {
  if (conn) await conn.end();
  if (adminConn) {
    await adminConn.query(`DROP DATABASE IF EXISTS \`${TEST_DB_NAME}\``);
    await adminConn.end();
  }
});

describe('audit_log.created_at server-side default (S139 Path BP)', () => {
  it('INFORMATION_SCHEMA reports column default as CURRENT_TIMESTAMP(3) post-migration 0037', async () => {
    const [rows] = (await conn.query(
      `SELECT COLUMN_DEFAULT, EXTRA
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'audit_log'
          AND COLUMN_NAME = 'created_at'`
    )) as [Array<{ COLUMN_DEFAULT: string | null; EXTRA: string | null }>, unknown];

    expect(rows.length).toBe(1);
    expect(rows[0]!.COLUMN_DEFAULT).toBe('CURRENT_TIMESTAMP(3)');
    expect(rows[0]!.COLUMN_DEFAULT).not.toContain('1970');
  });

  it('INSERT without explicit created_at stamps the row at INSERT time (within ~5s of NOW(), NOT 1970)', async () => {
    await conn.query(`INSERT INTO audit_log (action_type, payload_json) VALUES (?, ?)`, [
      'test.s139.created_at_default',
      JSON.stringify({ source: 's139_test' }),
    ]);

    // Compare server-side against the server's OWN clock so the assertion is
    // independent of the test host's timezone (a wall-clock read through a
    // non-tz-pinned connection skews by the host UTC offset).
    const [rows] = (await conn.query(
      `SELECT TIMESTAMPDIFF(SECOND, created_at, NOW(3)) AS age_seconds,
              YEAR(created_at) AS created_year
         FROM audit_log
        WHERE action_type = 'test.s139.created_at_default'
        ORDER BY id DESC
        LIMIT 1`
    )) as [Array<{ age_seconds: number; created_year: number }>, unknown];

    expect(rows.length).toBe(1);
    expect(rows[0]!.age_seconds).toBeGreaterThanOrEqual(0);
    expect(rows[0]!.age_seconds).toBeLessThan(5);
    expect(rows[0]!.created_year).not.toBe(1970);
  });

  it('INSERT with explicit created_at honors the supplied value (server default does not override)', async () => {
    const explicit = new Date('2024-01-15T12:34:56.789Z');
    await conn.query(
      `INSERT INTO audit_log (action_type, payload_json, created_at) VALUES (?, ?, ?)`,
      [
        'test.s139.created_at_explicit',
        JSON.stringify({ source: 's139_test' }),
        explicit.toISOString().slice(0, 19).replace('T', ' ') + '.789',
      ]
    );

    const [rows] = (await conn.query(
      `SELECT created_at
         FROM audit_log
        WHERE action_type = 'test.s139.created_at_explicit'
        ORDER BY id DESC
        LIMIT 1`
    )) as [Array<{ created_at: Date }>, unknown];

    expect(rows.length).toBe(1);
    const createdAt = new Date(rows[0]!.created_at);
    expect(createdAt.getUTCFullYear()).toBe(2024);
    expect(createdAt.getUTCMonth()).toBe(0);
    expect(createdAt.getUTCDate()).toBe(15);
  });
});

describe('audit_log covering index sibling verification (S139 Path BP)', () => {
  it('audit_log_target_created_covering_idx exists post-migration 0038', async () => {
    const [rows] = (await conn.query(
      `SELECT INDEX_NAME, COLUMN_NAME, SEQ_IN_INDEX
         FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'audit_log'
          AND INDEX_NAME = 'audit_log_target_created_covering_idx'
        ORDER BY SEQ_IN_INDEX`
    )) as [Array<{ INDEX_NAME: string; COLUMN_NAME: string; SEQ_IN_INDEX: number }>, unknown];

    expect(rows.length).toBe(4);
    expect(rows.map((r) => r.COLUMN_NAME)).toEqual([
      'target_type',
      'target_id',
      'created_at',
      'action_type',
    ]);
  });
});
