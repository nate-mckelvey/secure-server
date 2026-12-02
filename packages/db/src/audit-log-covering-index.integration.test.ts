/**
 * S139 Path BP — integration tests for the audit_log per-resource covering
 * composite index (closes carry-NEW-S101). Verifies migration
 * 0038_audit_log_covering_index.sql actually creates the expected index
 * structure and that the MySQL planner uses it for the dominant per-resource
 * read pattern.
 *
 * Mirrors `audit-log-created-at-default.integration.test.ts` DB lifecycle.
 * Separate TEST_DB_NAME suffix so parallel test files don't collide.
 *
 * Test plan:
 *   1. Index column composition matches the migration: (target_type,
 *      target_id, created_at, action_type) in SEQ_IN_INDEX order.
 *   2. After inserting a moderate number of audit_log rows (mix of
 *      target_types + target_ids), EXPLAIN on the dominant per-resource
 *      read query reports the new index as the chosen `key`.
 *   3. The same EXPLAIN does NOT report `Using filesort` for the
 *      ORDER BY created_at DESC clause — the index satisfies the order.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mysql from 'mysql2/promise';

import { applyAllMigrations } from './test-utils/apply-migrations';

const TEST_DB_NAME = `client_s139_audit_log_covering_index_test_${Date.now()}`;

let conn: mysql.Connection;
let adminConn: mysql.Connection;

beforeAll(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'audit-log-covering-index.integration.test: DATABASE_URL not set. ' +
        'Set it to the dev container URL (mysql://client:client@127.0.0.1:3306/client_dev) ' +
        'and re-run `pnpm test:integration`.'
    );
  }

  const parsed = new URL(url);
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error(
      `audit-log-covering-index.integration.test: REFUSING to run against non-local host '${parsed.hostname}'.`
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

  // Insert ~150 audit_log rows across a small set of target_type/target_id
  // pairs so the planner has enough cardinality to prefer the index over a
  // table scan. The index pays for itself once the cluster size exceeds a
  // small threshold (~50 rows in practice; we pad to ~150 for headroom).
  const TARGET_TYPES = ['scheduler_cron', 'orchestrator_queue', 'service_order', 'users'];
  const ACTION_TYPES = [
    'admin.scheduler-cron.trigger-now.ok',
    'admin.scheduler-cron.trigger-now.rejected.lock_held',
    'cron.brand_os_stale_sweep.completed',
    'admin.scoped_query_bypass',
  ];
  const inserts: Promise<unknown>[] = [];
  let rowCount = 0;
  for (const targetType of TARGET_TYPES) {
    for (let targetId = 1; targetId <= 10; targetId++) {
      for (let i = 0; i < 4; i++) {
        const actionType = ACTION_TYPES[(targetId + i) % ACTION_TYPES.length]!;
        inserts.push(
          conn.query(
            `INSERT INTO audit_log (action_type, target_type, target_id, payload_json) VALUES (?, ?, ?, ?)`,
            [actionType, targetType, targetId, JSON.stringify({ i })]
          )
        );
        rowCount += 1;
      }
    }
  }
  await Promise.all(inserts);

  // Force a fresh ANALYZE so the planner has accurate cardinality stats.
  await conn.query('ANALYZE TABLE audit_log');

  if (rowCount !== 160) {
    throw new Error(
      `audit-log-covering-index.integration.test: expected to insert 160 rows, got ${rowCount}`
    );
  }
}, 60_000);

afterAll(async () => {
  if (conn) await conn.end();
  if (adminConn) {
    await adminConn.query(`DROP DATABASE IF EXISTS \`${TEST_DB_NAME}\``);
    await adminConn.end();
  }
});

describe('audit_log_target_created_covering_idx — structure (S139 Path BP)', () => {
  it('index exists with 4 columns in order (target_type, target_id, created_at, action_type)', async () => {
    const [rows] = (await conn.query(
      `SELECT INDEX_NAME, COLUMN_NAME, SEQ_IN_INDEX, COLLATION
         FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'audit_log'
          AND INDEX_NAME = 'audit_log_target_created_covering_idx'
        ORDER BY SEQ_IN_INDEX`
    )) as [
      Array<{
        INDEX_NAME: string;
        COLUMN_NAME: string;
        SEQ_IN_INDEX: number;
        COLLATION: string | null;
      }>,
      unknown,
    ];

    expect(rows.length).toBe(4);
    expect(rows.map((r) => r.COLUMN_NAME)).toEqual([
      'target_type',
      'target_id',
      'created_at',
      'action_type',
    ]);
    // Verify created_at is stored DESC at the index level (MySQL 8.x native
    // descending index columns; STATISTICS.COLLATION='D' for DESC, 'A' for ASC).
    expect(rows[2]!.COLUMN_NAME).toBe('created_at');
    expect(rows[2]!.COLLATION).toBe('D');
  });
});

describe('audit_log_target_created_covering_idx — query planner uses it (S139 Path BP)', () => {
  it('EXPLAIN for the dominant per-resource read pattern picks the new covering index', async () => {
    const [rows] = (await conn.query(
      `EXPLAIN FORMAT=JSON
       SELECT id, action_type, target_type, target_id, actor_user_id, created_at
         FROM audit_log
        WHERE target_type = ? AND target_id = ?
        ORDER BY created_at DESC
        LIMIT 5`,
      ['scheduler_cron', 1]
    )) as [Array<{ EXPLAIN: string }>, unknown];

    expect(rows.length).toBe(1);
    const plan = JSON.parse(rows[0]!.EXPLAIN) as { query_block: Record<string, unknown> };
    const planText = JSON.stringify(plan);
    expect(planText).toContain('audit_log_target_created_covering_idx');
  });

  it('EXPLAIN does NOT report "Using filesort" for the ORDER BY created_at DESC path', async () => {
    const [rows] = (await conn.query(
      `EXPLAIN
       SELECT id, action_type, target_type, target_id, actor_user_id, created_at
         FROM audit_log
        WHERE target_type = ? AND target_id = ?
        ORDER BY created_at DESC
        LIMIT 5`,
      ['scheduler_cron', 1]
    )) as [Array<{ Extra: string | null; key: string | null }>, unknown];

    expect(rows.length).toBe(1);
    const extra = rows[0]!.Extra ?? '';
    expect(extra).not.toContain('Using filesort');
    expect(rows[0]!.key).toBe('audit_log_target_created_covering_idx');
  });
});
