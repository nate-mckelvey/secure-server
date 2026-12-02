/**
 * Integration tests for the S37 / Path AG `chat_messages.idempotency_key`
 * column + UNIQUE (chat_session_id, idempotency_key) backstop.
 *
 * Hits a real MySQL 8.4.9 instance — runs against a freshly-created test
 * database (NOT the dev seed DB) so tests start clean and don't pollute
 * the developer's local state.
 *
 * Requires:
 *   - DATABASE_URL set to a localhost MySQL URL.
 *   - `pnpm db:up` has the dev MySQL container running, OR the client-portal-mysql
 *     container is already up from a previous session (footgun #116).
 *
 * Run via `pnpm test:integration`.
 *
 * Coverage matrix:
 *   1. INSERT IGNORE with same (session, key) → first affected=1, second
 *      affected=0. Race-loss path in sendMessage relies on this.
 *   2. INSERT IGNORE with same key but DIFFERENT sessions → both succeed.
 *      Confirms the UNIQUE is composite-not-singular.
 *   3. INSERT IGNORE with same session but DIFFERENT keys → both succeed.
 *      Multiple distinct retries from the same chat session don't conflict.
 *   4. INSERT with NULL key (legacy / non-keyed insert path) — multiple
 *      NULL keys per session OK. Confirms MySQL's NULL-not-equal-NULL
 *      semantics on UNIQUE composites.
 *   5. The pre-check SELECT used by sendMessage's dedup short-circuit
 *      finds a row inserted with a key, and returns nothing for an
 *      unused key. Pins the indexed-lookup path the optimistic-UI code
 *      depends on.
 *   6. Adversarial: INSERT (without IGNORE) with a duplicate (session,
 *      key) raises ER_DUP_ENTRY. Confirms the UNIQUE constraint is
 *      actually enforced — not just declared.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mysql from 'mysql2/promise';

import { applyAllMigrations } from './test-utils/apply-migrations';

const TEST_DB_NAME = `client_s37_path_ag_test_${Date.now()}`;

let conn: mysql.Connection;
let adminConn: mysql.Connection;

beforeAll(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'chat-messages-idempotency.integration.test: DATABASE_URL not set. ' +
        'Set it to the dev container URL (mysql://client:client@127.0.0.1:3306/client_dev) ' +
        'and re-run `pnpm test:integration`.'
    );
  }

  const parsed = new URL(url);
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error(
      `chat-messages-idempotency.integration.test: REFUSING to run against non-local host '${parsed.hostname}'. ` +
        `This test creates a throwaway DB; only localhost is allowed.`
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
});

afterAll(async () => {
  if (conn) await conn.end();
  if (adminConn) {
    await adminConn.query(`DROP DATABASE IF EXISTS \`${TEST_DB_NAME}\``);
    await adminConn.end();
  }
});

interface InsertResult {
  insertId: number;
  affectedRows: number;
}

async function createUserAndChatSession(): Promise<{ userId: number; sessionId: number }> {
  const [userResult] = (await conn.execute(
    `INSERT INTO users (email, name, image, email_verified, role, created_at, updated_at)
     VALUES (?, 'Test', NULL, NULL, 'client_user', NOW(3), NOW(3))`,
    [`test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`]
  )) as unknown as [InsertResult, unknown];
  const userId = userResult.insertId;

  const [sessionResult] = (await conn.execute(
    `INSERT INTO chat_sessions (owner_user_id, name, status, created_at, updated_at, last_message_at)
     VALUES (?, 'idempotency test session', 'active', NOW(3), NOW(3), NOW(3))`,
    [userId]
  )) as unknown as [InsertResult, unknown];
  return { userId, sessionId: sessionResult.insertId };
}

const KEY_A = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const KEY_B = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const KEY_C = 'cccccccc-cccc-4ccc-cccc-cccccccccccc';

async function insertUserMessageWithKey(opts: {
  sessionId: number;
  content: string;
  key: string | null;
  ignore: boolean;
}): Promise<number> {
  const stmt = opts.ignore
    ? `INSERT IGNORE INTO chat_messages
         (chat_session_id, role, content_markdown, structured_payload, idempotency_key, created_at)
       VALUES (?, 'user', ?, NULL, ?, NOW(3))`
    : `INSERT INTO chat_messages
         (chat_session_id, role, content_markdown, structured_payload, idempotency_key, created_at)
       VALUES (?, 'user', ?, NULL, ?, NOW(3))`;
  const [result] = (await conn.execute(stmt, [
    opts.sessionId,
    opts.content,
    opts.key,
  ])) as unknown as [InsertResult, unknown];
  return result.affectedRows;
}

// ---------------------------------------------------------------------------
// 1. INSERT IGNORE — same (session, key) — second insert is a silent no-op
// ---------------------------------------------------------------------------

describe('chat_messages.idempotency_key — race-safe INSERT IGNORE backstop', () => {
  it('first INSERT IGNORE with a key returns affectedRows=1; duplicate returns 0', async () => {
    const { sessionId } = await createUserAndChatSession();

    const first = await insertUserMessageWithKey({
      sessionId,
      content: 'hello',
      key: KEY_A,
      ignore: true,
    });
    expect(first).toBe(1);

    // Second attempt with the same (session, key) — race-loss path.
    const second = await insertUserMessageWithKey({
      sessionId,
      content: 'hello again — should be ignored',
      key: KEY_A,
      ignore: true,
    });
    expect(second).toBe(0);

    // Confirm only ONE row landed.
    const [rows] = (await conn.execute(
      `SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ? AND idempotency_key = ?`,
      [sessionId, KEY_A]
    )) as unknown as [{ n: number }[], unknown];
    expect(rows[0]?.n).toBe(1);
  });

  it('the surviving row carries the FIRST insert content (race-loss preserves earliest)', async () => {
    const { sessionId } = await createUserAndChatSession();

    await insertUserMessageWithKey({
      sessionId,
      content: 'first attempt',
      key: KEY_A,
      ignore: true,
    });
    await insertUserMessageWithKey({
      sessionId,
      content: 'second attempt — should be ignored',
      key: KEY_A,
      ignore: true,
    });

    const [rows] = (await conn.execute(
      `SELECT content_markdown FROM chat_messages WHERE chat_session_id = ? AND idempotency_key = ?`,
      [sessionId, KEY_A]
    )) as unknown as [{ content_markdown: string }[], unknown];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.content_markdown).toBe('first attempt');
  });
});

// ---------------------------------------------------------------------------
// 2. Composite UNIQUE — same key allowed across DIFFERENT sessions
// ---------------------------------------------------------------------------

describe('chat_messages.idempotency_key — composite UNIQUE scope', () => {
  it('same key in DIFFERENT sessions does not conflict', async () => {
    const { sessionId: s1 } = await createUserAndChatSession();
    const { sessionId: s2 } = await createUserAndChatSession();

    const first = await insertUserMessageWithKey({
      sessionId: s1,
      content: 'session 1 msg',
      key: KEY_B,
      ignore: true,
    });
    const second = await insertUserMessageWithKey({
      sessionId: s2,
      content: 'session 2 msg',
      key: KEY_B, // SAME KEY, different session
      ignore: true,
    });
    expect(first).toBe(1);
    expect(second).toBe(1);
  });

  it('different keys in the SAME session do not conflict', async () => {
    const { sessionId } = await createUserAndChatSession();

    const first = await insertUserMessageWithKey({
      sessionId,
      content: 'first message',
      key: KEY_A,
      ignore: true,
    });
    const second = await insertUserMessageWithKey({
      sessionId,
      content: 'second message',
      key: KEY_C, // DIFFERENT KEY, same session
      ignore: true,
    });
    expect(first).toBe(1);
    expect(second).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 3. NULL key — multiple NULLs in same session allowed (MySQL semantics)
// ---------------------------------------------------------------------------

describe('chat_messages.idempotency_key — NULL key tolerance', () => {
  it('multiple NULL keys in the same session do NOT conflict', async () => {
    const { sessionId } = await createUserAndChatSession();

    const first = await insertUserMessageWithKey({
      sessionId,
      content: 'legacy insert 1',
      key: null,
      ignore: true,
    });
    const second = await insertUserMessageWithKey({
      sessionId,
      content: 'legacy insert 2',
      key: null,
      ignore: true,
    });
    const third = await insertUserMessageWithKey({
      sessionId,
      content: 'legacy insert 3',
      key: null,
      ignore: true,
    });
    expect(first).toBe(1);
    expect(second).toBe(1);
    expect(third).toBe(1);

    const [rows] = (await conn.execute(
      `SELECT COUNT(*) AS n FROM chat_messages WHERE chat_session_id = ? AND idempotency_key IS NULL`,
      [sessionId]
    )) as unknown as [{ n: number }[], unknown];
    expect(rows[0]?.n).toBe(3);
  });

  it('NULL key alongside non-NULL keys does not conflict in either direction', async () => {
    const { sessionId } = await createUserAndChatSession();

    await insertUserMessageWithKey({ sessionId, content: 'keyed', key: KEY_A, ignore: true });
    const nullSide = await insertUserMessageWithKey({
      sessionId,
      content: 'unkeyed legacy',
      key: null,
      ignore: true,
    });
    const keyedAgain = await insertUserMessageWithKey({
      sessionId,
      content: 'another keyed',
      key: KEY_B,
      ignore: true,
    });
    expect(nullSide).toBe(1);
    expect(keyedAgain).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 4. Pre-check SELECT — sendMessage's dedup short-circuit lookup
// ---------------------------------------------------------------------------

describe('chat_messages.idempotency_key — pre-check SELECT (dedup short-circuit)', () => {
  it('finds the row inserted with a given key', async () => {
    const { sessionId } = await createUserAndChatSession();
    await insertUserMessageWithKey({
      sessionId,
      content: 'persisted body',
      key: KEY_A,
      ignore: true,
    });

    const [rows] = (await conn.execute(
      `SELECT id, content_markdown
         FROM chat_messages
         WHERE chat_session_id = ? AND idempotency_key = ?
         LIMIT 1`,
      [sessionId, KEY_A]
    )) as unknown as [{ id: number; content_markdown: string }[], unknown];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.content_markdown).toBe('persisted body');
  });

  it('returns empty when the key has never been used', async () => {
    const { sessionId } = await createUserAndChatSession();

    const [rows] = (await conn.execute(
      `SELECT id FROM chat_messages WHERE chat_session_id = ? AND idempotency_key = ? LIMIT 1`,
      [sessionId, 'dddddddd-dddd-4ddd-dddd-dddddddddddd']
    )) as unknown as [{ id: number }[], unknown];
    expect(rows).toHaveLength(0);
  });

  it('does not match across sessions even when the key is the same', async () => {
    const { sessionId: s1 } = await createUserAndChatSession();
    const { sessionId: s2 } = await createUserAndChatSession();
    await insertUserMessageWithKey({
      sessionId: s1,
      content: 'session 1 only',
      key: KEY_C,
      ignore: true,
    });

    const [rowsForS2] = (await conn.execute(
      `SELECT id FROM chat_messages WHERE chat_session_id = ? AND idempotency_key = ? LIMIT 1`,
      [s2, KEY_C]
    )) as unknown as [{ id: number }[], unknown];
    expect(rowsForS2).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 5. UNIQUE enforcement — plain INSERT (no IGNORE) raises on duplicate
// ---------------------------------------------------------------------------

describe('chat_messages.idempotency_key — UNIQUE constraint enforcement', () => {
  it('plain INSERT with a duplicate (session, key) raises ER_DUP_ENTRY', async () => {
    const { sessionId } = await createUserAndChatSession();

    await insertUserMessageWithKey({
      sessionId,
      content: 'first',
      key: KEY_A,
      ignore: false,
    });

    await expect(
      insertUserMessageWithKey({
        sessionId,
        content: 'second — should throw',
        key: KEY_A,
        ignore: false,
      })
    ).rejects.toThrow(/ER_DUP_ENTRY|Duplicate entry/);
  });
});
