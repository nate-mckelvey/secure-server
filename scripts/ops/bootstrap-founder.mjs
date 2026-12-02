/**
 * scripts/ops/bootstrap-founder.mjs
 *
 * First-founder sign-in bootstrap — the executable form of first-deploy
 * gotcha:
 * fresh seeds have no passwords and no Google OAuth client exists yet, so
 * NOBODY can sign in to a freshly deployed portal. This script bcrypt-hashes
 * a temp password locally (rounds 12) and emits the idempotent
 * `user_credentials` upsert to run via SSH mysql on the server.
 *
 * The password NEVER travels to the server — only its bcrypt hash does.
 *
 * Usage:
 *   node scripts/ops/bootstrap-founder.mjs --email support@example.com
 *     → generates a random temp password, prints it ONCE + the SQL.
 *   node scripts/ops/bootstrap-founder.mjs --email support@example.com --password '<temp>'
 *     → uses the given password (when it's already agreed via your password manager).
 *   node scripts/ops/bootstrap-founder.mjs --email founder@example.com --local
 *     → LOCAL DEV: applies the SQL straight to the docker-compose MySQL, using
 *       DATABASE_URL from packages/db/.env (written by the new-client CLI).
 *
 * Then on the server (deploy-runbook step):
 *   ssh <master>@<host>
 *   mysql -u<db_user> -p <db_name>   # creds from private_html/.env.production
 *   <paste the SQL>
 *
 * The founder signs in with the temp password, enrolls 2FA, and ROTATES the
 * password immediately (/account/security). Requires
 * CREDENTIALS_LOGIN_ENABLED=1 (the chassis default).
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// bcryptjs lives in packages/shared's deps — resolve from there.
const require = createRequire(resolve(repoRoot, 'packages/shared/package.json'));
const bcrypt = require('bcryptjs');

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const email = flag('--email');
if (!email || !/.+@.+\..+/.test(email)) {
  console.error('bootstrap-founder: pass --email <founder-email> (must exist in users, seeded from client.config.json)');
  process.exit(2);
}

const generated = !flag('--password');
// URL-safe, unambiguous, 20 chars — a TEMP password, rotated on first login.
const password = flag('--password') ?? randomBytes(24).toString('base64url').replace(/[-_]/g, 'x').slice(0, 20);
const hash = bcrypt.hashSync(password, 12);

const sql = `-- Founder bootstrap for ${email} (idempotent; requires the users row to exist — run db:seed first)
INSERT INTO user_credentials (user_id, password_hash, hash_scheme, created_at, updated_at)
SELECT u.id, '${hash}', 'bcrypt', NOW(3), NOW(3)
  FROM users u WHERE u.email = '${email.replace(/'/g, "''")}'
ON DUPLICATE KEY UPDATE
  password_hash = VALUES(password_hash),
  hash_scheme = 'bcrypt',
  failed_attempt_count = 0,
  locked_until = NULL,
  updated_at = NOW(3);
-- Verify: expect 1 row
SELECT u.email, c.hash_scheme, c.updated_at
  FROM user_credentials c JOIN users u ON u.id = c.user_id
 WHERE u.email = '${email.replace(/'/g, "''")}';`;

console.log('================ founder bootstrap ================');
if (generated) {
  console.log(`TEMP PASSWORD (shown ONCE — save it in your password manager, tell the founder, rotate on first login):`);
  console.log(`  ${password}`);
} else {
  console.log('Using the password you supplied (not echoed).');
}
if (args.includes('--local')) {
  const envText = readFileSync(resolve(repoRoot, 'packages/db/.env'), 'utf8');
  const urlLine = envText.split(/\r?\n/).find((l) => l.startsWith('DATABASE_URL='));
  if (!urlLine) {
    console.error('bootstrap-founder: packages/db/.env has no DATABASE_URL line.');
    process.exit(2);
  }
  const url = new URL(urlLine.slice('DATABASE_URL='.length).trim());
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
    console.error('bootstrap-founder: --local only runs against a localhost DATABASE_URL.');
    process.exit(2);
  }
  const r = spawnSync(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'mysql',
      'mysql',
      `-u${decodeURIComponent(url.username)}`,
      `-p${decodeURIComponent(url.password)}`,
      url.pathname.slice(1),
    ],
    { cwd: repoRoot, input: sql, encoding: 'utf8' }
  );
  if (r.status !== 0) {
    console.error(r.stderr || r.stdout);
    console.error(
      'bootstrap-founder: applying to the local DB failed (is `pnpm db:up` running and `pnpm db:seed` done?).'
    );
    process.exit(1);
  }
  console.log('\nApplied to the local database:\n' + r.stdout.trim());
  console.log('\nSign in at http://localhost:3000/auth/signin with that email and password.');
} else {
  console.log('\nRun this on the server (mysql -u<db_user> -p <db_name>, creds from private_html/.env.production):\n');
  console.log(sql);
}
console.log('\nAfter first sign-in: enroll 2FA, then rotate the password at /account/security.');
