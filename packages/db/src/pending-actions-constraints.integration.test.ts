/**
 * R3 (promise-audit Wave 3) — proves the 0003 CHECK constraints on
 * `pending_actions` reject each invalid case and admit the valid
 * lifecycle shapes.
 *
 * Context: pending_actions has NO production readers or writers — these
 * constraints make the two-person-approval SCHEMA claim true, but the
 * control is NOT operational until a real flow is wired through the
 * queue. These tests are therefore the ONLY executable spec of the
 * lifecycle the table models:
 *
 *   1. pending_actions_proposer_ne_approver_chk — approver may never be
 *      the proposer (NULL approver passes: pending rows + self-cancel).
 *   2. pending_actions_decided_reason_chk — decided rows
 *      (approved/rejected/cancelled/executed) need a non-empty
 *      (post-TRIM) decision_reason.
 *   3. pending_actions_decided_approver_chk — approved/rejected/executed
 *      rows must record an approver (cancelled exempt for self-cancel).
 *
 * Requires DATABASE_URL pointing at a localhost MySQL (the dev container
 * by default). Runs in its own throwaway database; same setup pattern as
 * cross-tenant.integration.test.ts.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mysql from 'mysql2/promise';

import { applyAllMigrations } from './test-utils/apply-migrations';

const TEST_DB_NAME = `client_portal_pending_actions_test_${Date.now()}`;

/** MySQL ER_CHECK_CONSTRAINT_VIOLATED. */
const CHECK_VIOLATED_ERRNO = 3819;

let conn: mysql.Connection;
let adminConn: mysql.Connection;

let proposerId = 0;
let approverId = 0;

interface InsertResult {
  insertId: number;
}

beforeAll(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'pending-actions-constraints.integration.test: DATABASE_URL not set. ' +
        'Set it to the dev-container DSN and re-run.'
    );
  }
  const parsed = new URL(url);
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error(
      `pending-actions-constraints.integration.test: REFUSING to run against non-local host '${parsed.hostname}'.`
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

  const [proposerResult] = (await conn.execute(
    `INSERT INTO users (email, name, role, email_verified, created_at, updated_at)
     VALUES ('p7-proposer@test.local', 'P7 Proposer', 'client_user', NOW(3), NOW(3), NOW(3))`
  )) as unknown as [InsertResult, unknown];
  proposerId = proposerResult.insertId;

  const [approverResult] = (await conn.execute(
    `INSERT INTO users (email, name, role, email_verified, created_at, updated_at)
     VALUES ('p7-approver@test.local', 'P7 Approver', 'client_user', NOW(3), NOW(3), NOW(3))`
  )) as unknown as [InsertResult, unknown];
  approverId = approverResult.insertId;
});

afterAll(async () => {
  if (conn) await conn.end();
  if (adminConn) {
    await adminConn.query(`DROP DATABASE IF EXISTS \`${TEST_DB_NAME}\``);
    await adminConn.end();
  }
});

interface PendingActionRowShape {
  status: string;
  approver: number | null;
  reason: string | null;
}

function insertRow(shape: PendingActionRowShape): Promise<unknown> {
  return conn.execute(
    `INSERT INTO pending_actions
       (action_type, proposer_user_id, approver_user_id, status,
        proposal_json, decision_reason, proposed_at)
     VALUES ('p7.test', ?, ?, ?, '{}', ?, NOW(3))`,
    [proposerId, shape.approver, shape.status, shape.reason]
  );
}

/** Asserts the insert fails with ER_CHECK_CONSTRAINT_VIOLATED naming the given constraint. */
async function expectCheckViolation(
  shape: PendingActionRowShape,
  constraintName: string
): Promise<void> {
  let caught: unknown = null;
  try {
    await insertRow(shape);
  } catch (err) {
    caught = err;
  }
  expect(caught, `expected INSERT ${JSON.stringify(shape)} to violate ${constraintName}`).not.toBe(
    null
  );
  const e = caught as { errno?: number; message?: string };
  expect(e.errno).toBe(CHECK_VIOLATED_ERRNO);
  expect(e.message).toContain(constraintName);
}

describe('pending_actions_proposer_ne_approver_chk', () => {
  it('rejects an approved row whose approver IS the proposer', async () => {
    await expectCheckViolation(
      { status: 'approved', approver: proposerId, reason: 'self-approval attempt' },
      'pending_actions_proposer_ne_approver_chk'
    );
  });

  it('rejects even a pending row that pre-assigns the proposer as approver', async () => {
    await expectCheckViolation(
      { status: 'pending', approver: proposerId, reason: null },
      'pending_actions_proposer_ne_approver_chk'
    );
  });

  it('admits an approved row with a DISTINCT approver and a reason', async () => {
    await insertRow({
      status: 'approved',
      approver: approverId,
      reason: 'looks correct; verified scope',
    });
  });
});

describe('pending_actions_decided_reason_chk', () => {
  it('rejects approved with a NULL reason', async () => {
    await expectCheckViolation(
      { status: 'approved', approver: approverId, reason: null },
      'pending_actions_decided_reason_chk'
    );
  });

  it('rejects rejected with a whitespace-only reason (TRIM enforced)', async () => {
    await expectCheckViolation(
      { status: 'rejected', approver: approverId, reason: '   ' },
      'pending_actions_decided_reason_chk'
    );
  });

  it('rejects cancelled with an empty reason', async () => {
    await expectCheckViolation(
      { status: 'cancelled', approver: null, reason: '' },
      'pending_actions_decided_reason_chk'
    );
  });

  it('rejects a direct-to-executed row with no reason (executed is a decided state)', async () => {
    await expectCheckViolation(
      { status: 'executed', approver: approverId, reason: null },
      'pending_actions_decided_reason_chk'
    );
  });

  it('admits a pending row with no reason (the reason does not exist yet)', async () => {
    await insertRow({ status: 'pending', approver: null, reason: null });
  });
});

describe('pending_actions_decided_approver_chk', () => {
  it('rejects approved with NO approver recorded (the vacuous-bypass case)', async () => {
    await expectCheckViolation(
      { status: 'approved', approver: null, reason: 'approved by nobody' },
      'pending_actions_decided_approver_chk'
    );
  });

  it('rejects rejected with NO approver recorded', async () => {
    await expectCheckViolation(
      { status: 'rejected', approver: null, reason: 'rejected by nobody' },
      'pending_actions_decided_approver_chk'
    );
  });

  it('admits a self-cancel: cancelled, approver NULL, reason present', async () => {
    await insertRow({ status: 'cancelled', approver: null, reason: 'proposer withdrew' });
  });
});
