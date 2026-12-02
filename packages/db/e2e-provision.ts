/**
 * packages/db/e2e-provision.ts
 *
 * Builds the throwaway database the Playwright suite (`pnpm test:e2e`) signs
 * in against. Every run starts clean:
 *
 *   1. DROP + CREATE `client_e2e` in the local docker MySQL (`pnpm db:up`);
 *   2. run every migration, then the reference seed modules;
 *   3. add one sign-in user per role with a fresh random password, plus a
 *      password-less `subject` user for the admin user-action specs to act on;
 *   4. write the connection URL, a per-run AUTH_SECRET and those credentials
 *      to e2e/.auth/run.json (gitignored) for playwright.config.ts.
 *
 * LOCAL ONLY: refuses any host other than 127.0.0.1 / localhost. The root
 * password is read from docker-compose.yml so the dev value lives in one
 * place.
 */

import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import mysql from 'mysql2/promise';

import { hashPasswordBcrypt } from '@client/shared';

const REPO_ROOT = resolve(__dirname, '..', '..');
const RUN_FILE = resolve(REPO_ROOT, 'e2e', '.auth', 'run.json');
const HOST = '127.0.0.1';
const PORT = 3308;
const DATABASE = 'client_e2e';
const APP_USER = 'client';

export const E2E_ROLES = ['founder', 'admin', 'builder', 'operator', 'client_user'] as const;
export type E2eRole = (typeof E2E_ROLES)[number];

function composeValue(key: string): string {
  const compose = readFileSync(resolve(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  const match = compose.match(new RegExp(`^\\s*${key}:\\s*(\\S+)\\s*$`, 'm'));
  if (!match?.[1]) throw new Error(`e2e-provision: ${key} not found in docker-compose.yml`);
  return match[1];
}

function mysqlUrl(user: string, password: string, database?: string): string {
  const auth = `${encodeURIComponent(user)}:${encodeURIComponent(password)}`;
  return `mysql://${auth}@${HOST}:${PORT}${database ? `/${database}` : ''}`;
}

function runDbScript(script: string, databaseUrl: string): void {
  const res = spawnSync('pnpm', ['exec', 'tsx', script], {
    cwd: __dirname,
    env: { ...process.env, DATABASE_URL: databaseUrl, NODE_ENV: 'development' },
    stdio: 'inherit',
    shell: true,
  });
  if (res.status !== 0) throw new Error(`e2e-provision: ${script} failed (exit ${res.status})`);
}

async function main(): Promise<void> {
  const rootPassword = composeValue('MYSQL_ROOT_PASSWORD');
  const appPassword = composeValue('MYSQL_PASSWORD');

  let root: mysql.Connection;
  try {
    root = await mysql.createConnection(mysqlUrl('root', rootPassword));
  } catch (err) {
    console.error(
      `e2e-provision: cannot reach MySQL on ${HOST}:${PORT} — start it with \`pnpm db:up\`.`
    );
    throw err;
  }
  await root.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``);
  await root.query(
    `CREATE DATABASE \`${DATABASE}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
  );
  await root.query(`GRANT ALL PRIVILEGES ON \`${DATABASE}\`.* TO '${APP_USER}'@'%'`);
  await root.end();
  console.info(`e2e-provision: recreated ${DATABASE}`);

  const databaseUrl = mysqlUrl(APP_USER, appPassword, DATABASE);
  runDbScript('migrate.ts', databaseUrl);
  runDbScript('seed.ts', databaseUrl);

  const conn = await mysql.createConnection(databaseUrl);
  const users: Record<E2eRole, { email: string; password: string }> = {} as never;
  for (const role of E2E_ROLES) {
    const email = `e2e-${role.replace('_', '-')}@client-e2e.test`;
    const password = randomBytes(18).toString('base64url');
    const [userRes] = (await conn.execute(
      `INSERT INTO users (email, name, role, created_at, updated_at)
       VALUES (?, ?, ?, NOW(3), NOW(3))`,
      [email, `E2E ${role}`, role]
    )) as unknown as [{ insertId: number }, unknown];
    await conn.execute(
      `INSERT INTO user_credentials
         (user_id, password_hash, hash_scheme, failed_attempt_count, created_at, updated_at)
       VALUES (?, ?, 'bcrypt', 0, NOW(3), NOW(3))`,
      [userRes.insertId, await hashPasswordBcrypt(password)]
    );
    users[role] = { email, password };
  }
  const subjectEmail = 'e2e-subject@client-e2e.test';
  const [subjectRes] = (await conn.execute(
    `INSERT INTO users (email, name, role, created_at, updated_at)
     VALUES (?, 'E2E subject', 'client_user', NOW(3), NOW(3))`,
    [subjectEmail]
  )) as unknown as [{ insertId: number }, unknown];
  await conn.end();

  mkdirSync(dirname(RUN_FILE), { recursive: true });
  writeFileSync(
    RUN_FILE,
    JSON.stringify(
      {
        databaseUrl,
        authSecret: randomBytes(32).toString('base64url'),
        users,
        subject: { id: subjectRes.insertId, email: subjectEmail },
      },
      null,
      2
    )
  );
  console.info(`e2e-provision: ${E2E_ROLES.length} users ready; run file written (gitignored)`);
}

main().catch((err) => {
  console.error('e2e-provision: FAILED', err);
  process.exit(1);
});
