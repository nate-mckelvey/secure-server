/**
 * scripts/verify/integration.mts — run the CI-only integration suite locally.
 *
 * Usage:
 *   pnpm verify:integration                 # every *.integration.test.ts
 *   pnpm verify:integration cleanup-tokens  # only files matching a filter
 *
 * Starts a throwaway MySQL (same server flags as CI) and Redis on spare ports
 * with a random root password, runs `pnpm db:migrate` then
 * `pnpm test:integration` against them, and removes both containers.
 *
 *   --image mysql:8.0.40   match CI exactly (default 8.4.9, already pulled
 *                          for docker-compose and the production version)
 *   --keep                 leave the containers running afterwards
 */

import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    image: { type: 'string', default: 'mysql:8.4.9' },
    'mysql-port': { type: 'string', default: '33998' },
    'redis-port': { type: 'string', default: '63998' },
    keep: { type: 'boolean', default: false },
  },
});

const MYSQL = 'client-integration-mysql';
const REDIS = 'client-integration-redis';
const ROOT_PASSWORD = randomBytes(12).toString('hex');
const DATABASE = 'client_integration';

function docker(args: string[], quiet = true) {
  return spawnSync('docker', args, { encoding: 'utf8', stdio: quiet ? 'pipe' : 'inherit' });
}

function pnpm(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync('pnpm', args, { stdio: 'inherit', env, shell: true });
}

docker(['rm', '-f', MYSQL, REDIS]);
const mysqlStart = docker([
  'run',
  '--rm',
  '-d',
  '--name',
  MYSQL,
  '-e',
  `MYSQL_ROOT_PASSWORD=${ROOT_PASSWORD}`,
  '-e',
  `MYSQL_DATABASE=${DATABASE}`,
  '-p',
  `127.0.0.1:${values['mysql-port']}:3306`,
  values.image!,
  '--character-set-server=utf8mb4',
  '--collation-server=utf8mb4_unicode_ci',
  '--log-bin-trust-function-creators=1',
]);
const redisStart = docker([
  'run',
  '--rm',
  '-d',
  '--name',
  REDIS,
  '-p',
  `127.0.0.1:${values['redis-port']}:6379`,
  'redis:7-alpine',
]);
if (mysqlStart.status !== 0 || redisStart.status !== 0) {
  console.error(mysqlStart.stderr || redisStart.stderr);
  process.exit(2);
}

let code = 1;
try {
  for (let i = 0; i < 60; i++) {
    const ping = docker(['exec', MYSQL, 'mysql', '-uroot', `-p${ROOT_PASSWORD}`, '-e', 'SELECT 1']);
    if (ping.status === 0) break;
    await new Promise((r) => setTimeout(r, 2000));
  }

  const env = {
    ...process.env,
    DATABASE_URL: `mysql://root:${ROOT_PASSWORD}@127.0.0.1:${values['mysql-port']}/${DATABASE}`,
    MYSQL_ROOT_PASSWORD: ROOT_PASSWORD,
    REDIS_URL_TEST: `redis://127.0.0.1:${values['redis-port']}`,
    REDIS_URL: '',
  };
  console.info(`Integration run on ${values.image} + redis:7-alpine\n`);
  if (pnpm(['db:migrate'], env).status !== 0) throw new Error('migrations failed');
  code = pnpm(['test:integration', ...positionals], env).status ?? 1;
} catch (err) {
  console.error(`verify:integration: ${(err as Error).message}`);
} finally {
  if (values.keep) {
    console.info(`\nContainers kept: ${MYSQL}, ${REDIS}`);
  } else {
    docker(['rm', '-f', MYSQL, REDIS]);
  }
}
process.exit(code);
