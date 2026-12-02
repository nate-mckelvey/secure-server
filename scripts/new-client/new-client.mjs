/**
 * scripts/new-client/new-client.mjs
 *
 * Create your own branded portal from Secure Server — the automation of
 * NEW-CLIENT-PORTAL-SOP.md §6–§11. One config file in, a gates-green repo
 * out.
 *
 * Usage (run from the Secure Server repo root):
 *   node scripts/new-client/new-client.mjs --config acme.config.json --dest D:/acme-portal
 *
 * Flags:
 *   --config <path>   REQUIRED. A filled-in client.config.json for the new
 *                     client (start from this repo's client.config.json).
 *   --dest <path>     REQUIRED. Target directory (must not exist). Keep it
 *                     SHORT — long base paths break vitest/ESM on Windows
 *                     via MAX_PATH (e.g. D:/acme-portal, not a deep nest).
 *   --env-out <path>  Also generate .env.production (fresh secrets) at this
 *                     path OUTSIDE the dest repo, via gen-env-production.
 *   --skip-install    Skip pnpm install + gates (copy/rename/git only).
 *   --skip-gates      Install but skip typecheck/tests.
 *
 * What it does, in order:
 *   1. Validate the config (slug/scope/domain/users/ports).
 *   2. Fork-by-copy template -> dest (SOP §6 exclusions; no git history).
 *   3. Verify no secrets copied (.env* other than .env.example).
 *   4. Write the client's config as dest/client.config.json.
 *   5. Rename sweep (SOP §7): template placeholder tokens -> client identity,
 *      ordered most-specific-first. UTF-8 no-BOM throughout (Node default).
 *   6. Allocate local dev ports (docker-compose + .env refs from dev.*).
 *   7. Write apps/web/.env.local + packages/db/.env for local dev (DATABASE_URL
 *      on the client's port, fresh local-only auth/encryption keys,
 *      dormant-by-default everything else).
 *   8. git init -b main, pristine commit, tag fork-baseline.
 *   9. pnpm install, then gates: pnpm typecheck + pure vitest suite.
 *      (Integration suite needs docker containers — run per SOP §11
 *      after `pnpm db:up`; printed as a next step.)
 *
 * NOT automated (by design — human/panel steps, see SOP):
 *   Server creation, DNS/SSL, GitHub repo creation + secrets, your password
 *   manager, and (optional) DevJock provisioning
 *   (scripts/devjock/provision-orchestrator).
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const templateRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

// ---- args -------------------------------------------------------------------

const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
const CONFIG_PATH = argValue('--config');
const DEST = argValue('--dest');
const ENV_OUT = argValue('--env-out');
const SKIP_INSTALL = args.includes('--skip-install');
const SKIP_GATES = args.includes('--skip-gates');

function die(msg) {
  console.error(`new-client: ${msg}`);
  process.exit(2);
}

if (!CONFIG_PATH || !DEST) {
  die('usage: node scripts/new-client/new-client.mjs --config <client.config.json> --dest <dir>');
}

// ---- 1. load + validate config ---------------------------------------------

const cfg = JSON.parse(readFileSync(resolve(CONFIG_PATH), 'utf8'));

function required(path, value, test, hint) {
  if (!test(value)) die(`config ${path} invalid${hint ? ` — ${hint}` : ''} (got: ${JSON.stringify(value)})`);
}
required('client.name', cfg.client?.name, (v) => typeof v === 'string' && v.length > 1);
required('client.slug', cfg.client?.slug, (v) => /^[a-z][a-z0-9-]{1,30}$/.test(v ?? ''), 'lowercase letters/digits/hyphens');
required('client.npmScope', cfg.client?.npmScope, (v) => /^@[a-z][a-z0-9-]*$/.test(v ?? ''), 'like @acme');
required('client.primaryContactEmail', cfg.client?.primaryContactEmail, (v) => /.+@.+\..+/.test(v ?? ''));
required('portal.productName', cfg.portal?.productName, (v) => typeof v === 'string' && v.length > 1);
required('portal.domain', cfg.portal?.domain, (v) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(v ?? ''), 'like portal.acme.com');
required('users', cfg.users, (v) => Array.isArray(v) && v.length > 0, 'at least one initial user');
for (const [i, u] of (cfg.users ?? []).entries()) {
  required(`users[${i}]`, u, (v) => v?.email && v?.name && v?.role, 'email+name+role');
}
required('dev.mysqlPort', cfg.dev?.mysqlPort, (v) => Number.isInteger(v) && v > 1024 && v < 65536, 'unique per client repo');
required('dev.redisTestPort', cfg.dev?.redisTestPort, (v) => Number.isInteger(v) && v > 1024 && v < 65536);
required('pm2Prefix', cfg.pm2Prefix, (v) => /^[a-z][a-z0-9-]*$/.test(v ?? ''));
required('mcpBearerEnvVar', cfg.mcpBearerEnvVar, (v) => /^[A-Z][A-Z0-9_]*$/.test(v ?? ''), 'like ACME_MCP_BEARER_TOKEN');

const slug = cfg.client.slug;
const scope = cfg.client.npmScope;
const dest = resolve(DEST);
if (existsSync(dest)) die(`dest already exists: ${dest}`);
if (dest.length > 40) {
  console.warn(
    `new-client: WARNING dest path is ${dest.length} chars — long base paths + pnpm's .pnpm store can exceed Windows MAX_PATH and break vitest ESM resolution. Prefer a short root like D:/${slug}-portal.`
  );
}

console.log(`new-client: ${cfg.client.name} (${slug}) -> ${dest}`);

// ---- 2. fork-by-copy --------------------------------------------------------

const EXCLUDE_DIRS = new Set(['node_modules', '.git', '.next', '.claude', 'dist', '.turbo', 'coverage']);
function copyFilter(src) {
  const name = basename(src);
  if (EXCLUDE_DIRS.has(name)) return false;
  if (name.endsWith('.tsbuildinfo')) return false;
  // every .env* except .env.example
  if (name.startsWith('.env') && name !== '.env.example') return false;
  return true;
}
mkdirSync(dest, { recursive: true });
cpSync(templateRoot, dest, { recursive: true, filter: copyFilter });
console.log('new-client: copied template (fork-by-copy, no git history)');

// ---- 3. verify no secrets ---------------------------------------------------

function findEnvFiles(dir) {
  const hits = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (!EXCLUDE_DIRS.has(entry)) hits.push(...findEnvFiles(p));
    } else if (entry.startsWith('.env') && entry !== '.env.example') {
      hits.push(p);
    }
  }
  return hits;
}
const envLeaks = findEnvFiles(dest);
if (envLeaks.length > 0) die(`secret files copied — remove and re-run: ${envLeaks.join(', ')}`);
console.log('new-client: no secrets copied (only .env.example present)');

// ---- 4. write the client's config ------------------------------------------

writeFileSync(join(dest, 'client.config.json'), JSON.stringify(cfg, null, 2) + '\n', 'utf8');

// ---- 5. rename sweep --------------------------------------------------------

// Ordered most-specific-first. These are the template's placeholder tokens.
const RENAMES = [
  ['client-portal-template', `${slug}-portal`],
  ['client_portal_mysql_data', `${slug}_portal_mysql_data`],
  ['client-portal-mysql', `${slug}-portal-mysql`],
  ['client-portal', `${slug}-portal`],
  ['client_root_dev', `${slug}_root_dev`],
  ['client_dev', `${slug}_dev`],
  [`@client/`, `${scope}/`],
  ['client-web', `${cfg.pm2Prefix}-web`],
  ['client-worker', `${cfg.pm2Prefix}-worker`],
  ['client-scheduler', `${cfg.pm2Prefix}-scheduler`],
  ['client-mcp-public', `${cfg.pm2Prefix}-mcp-public`],
  ['client-staging', `${cfg.pm2Prefix}-staging`],
  ['client-orchestrator', `${slug}-orchestrator`],
  ['CLIENT_MCP_BEARER_TOKEN', cfg.mcpBearerEnvVar],
  ['portal.example.com', cfg.portal.domain],
  ['support@example.com', cfg.client.primaryContactEmail],
  ['Example Client', cfg.client.name],
  ['Client Portal', cfg.portal.productName],
  ['ClientPortal', cfg.devjock?.mcpServerName ?? `${cfg.client.name.replace(/[^A-Za-z0-9]/g, '')}Portal`],
  // dev ports (template defaults 3308 / 6381) — host-port forms only.
  ['127.0.0.1:3308', `127.0.0.1:${cfg.dev.mysqlPort}`],
  [`'127.0.0.1:3308:3306'`, `'127.0.0.1:${cfg.dev.mysqlPort}:3306'`],
  ['127.0.0.1:6381', `127.0.0.1:${cfg.dev.redisTestPort}`],
];

function* walkFiles(dir) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (!EXCLUDE_DIRS.has(entry)) yield* walkFiles(p);
    } else {
      yield p;
    }
  }
}

const BINARY_EXT = new Set(['.png', '.ico', '.jpg', '.jpeg', '.woff', '.woff2', '.gz']);
let renamedFiles = 0;
for (const file of walkFiles(dest)) {
  const ext = file.slice(file.lastIndexOf('.')).toLowerCase();
  if (BINARY_EXT.has(ext)) continue;
  const before = readFileSync(file, 'utf8');
  let after = before;
  for (const [from, to] of RENAMES) after = after.split(from).join(to);
  if (after !== before) {
    writeFileSync(file, after, 'utf8'); // Node writes UTF-8 without BOM
    renamedFiles++;
  }
}
// The docker-compose port line uses '3308:3306' with quotes handled above;
// docker-compose.yml itself was renamed by the token list (container/db names).
console.log(`new-client: rename sweep done (${renamedFiles} files)`);

// ---- 6/7. local dev env -----------------------------------------------------

const localKey = () => randomBytes(32).toString('base64');
const dbEnv = `DATABASE_URL=mysql://${slug}:${slug}@127.0.0.1:${cfg.dev.mysqlPort}/${slug}_dev
MYSQL_ROOT_PASSWORD=${slug}_root_dev
`;
const envLocal = `# Local dev env for ${cfg.client.name} — generated by new-client.mjs.
# The keys below are fresh, local-only values: never reuse them in
# production, never commit this file. Unset features stay dormant.
${dbEnv}NEXT_PUBLIC_SITE_URL=http://localhost:3000
AUTH_SECRET=${localKey()}
CREDENTIALS_LOGIN_ENABLED=1
TOTP_ENCRYPTION_KEY=${localKey()}
CLIENT_CONNECTIONS_ENCRYPTION_KEY=${localKey()}
WEBAUTHN_RP_ID=localhost
WEBAUTHN_ORIGIN=http://localhost:3000
AI_PROVIDER=none
REDIS_URL_TEST=redis://127.0.0.1:${cfg.dev.redisTestPort}
`;
writeFileSync(join(dest, 'apps', 'web', '.env.local'), envLocal, 'utf8');
// migrate.ts / seed.ts load dotenv from packages/db (their cwd under pnpm --filter).
writeFileSync(join(dest, 'packages', 'db', '.env'), dbEnv, 'utf8');
console.log('new-client: wrote apps/web/.env.local + packages/db/.env (dev DB on port ' + cfg.dev.mysqlPort + ')');

// docker-compose user/password follow the slug (db user = slug), which the
// rename sweep cannot infer from the 'client' literal safely — patch directly.
const composePath = join(dest, 'docker-compose.yml');
let compose = readFileSync(composePath, 'utf8');
compose = compose
  .replace(/MYSQL_USER: client\b/, `MYSQL_USER: ${slug}`)
  .replace(/MYSQL_PASSWORD: client\b/, `MYSQL_PASSWORD: ${slug}`)
  .replace(/mysql:\/\/client:client@/g, `mysql://${slug}:${slug}@`);
writeFileSync(composePath, compose, 'utf8');

// .env.example carries the same connection-string hint.
const envExamplePath = join(dest, '.env.example');
let envExample = readFileSync(envExamplePath, 'utf8');
envExample = envExample.replace(/mysql:\/\/client:client@/g, `mysql://${slug}:${slug}@`);
envExample = envExample.replace(/^REDIS_KEY_PREFIX=client$/m, `REDIS_KEY_PREFIX=${slug}`);
writeFileSync(envExamplePath, envExample, 'utf8');

// ---- 8. git init ------------------------------------------------------------

function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: dest, stdio: 'pipe', encoding: 'utf8', shell: process.platform === 'win32', ...opts });
  if (r.status !== 0) {
    console.error(r.stdout ?? '');
    console.error(r.stderr ?? '');
    die(`command failed: ${cmd} ${cmdArgs.join(' ')}`);
  }
  return r.stdout;
}

run('git', ['init', '-b', 'main']);
// Use the machine's git identity; fall back to the first configured user.
const hasIdentity = spawnSync('git', ['config', 'user.email'], { cwd: dest, encoding: 'utf8' }).stdout?.trim();
if (!hasIdentity) {
  run('git', ['config', 'user.name', cfg.users[0].name]);
  run('git', ['config', 'user.email', cfg.users[0].email]);
}
const templateSha = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
  cwd: templateRoot,
  encoding: 'utf8',
  shell: process.platform === 'win32',
}).stdout?.trim();
run('git', ['add', '-A']);
// -F file form: shell:true on Windows re-splits a multi-word -m argument.
const msgPath = join(dest, '.git', 'NEW_CLIENT_COMMIT_MSG');
writeFileSync(msgPath, `Pristine instantiation of ${slug}-portal from secure-server@${templateSha ?? 'unknown'}\n`, 'utf8');
run('git', ['commit', '--no-verify', '-q', '-F', msgPath]);
run('git', ['tag', 'fork-baseline']);
console.log(`new-client: git initialized, fork-baseline tagged (template @ ${templateSha ?? 'unknown'})`);

// ---- optional: production env ----------------------------------------------

if (ENV_OUT) {
  const r = spawnSync('node', [join(dest, 'scripts', 'ops', 'gen-env-production.mjs'), '--out', resolve(ENV_OUT)], {
    cwd: dest,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (r.status !== 0) die('gen-env-production failed');
}

// ---- 9. install + gates -----------------------------------------------------

const results = [];
if (!SKIP_INSTALL) {
  console.log('new-client: pnpm install ...');
  run('pnpm', ['install'], { stdio: 'inherit' });
  results.push(['pnpm install', 'OK']);

  if (!SKIP_GATES) {
    console.log('new-client: gate — pnpm typecheck ...');
    run('pnpm', ['typecheck'], { stdio: 'inherit' });
    results.push(['typecheck (10 projects)', 'OK']);

    console.log('new-client: gate — pure vitest suite ...');
    run('npx', ['vitest', 'run'], { stdio: 'inherit' });
    results.push(['pure test suite', 'OK']);
  }
}

// ---- report -----------------------------------------------------------------

console.log('\n================ new-client: DONE ================');
for (const [step, status] of results) console.log(`  ${status.padEnd(4)} ${step}`);
console.log(`
Next steps (SOP order):
  1. cd ${dest} && pnpm db:up && pnpm db:migrate && pnpm db:seed
  2. Integration gate: DATABASE_URL=mysql://${slug}:${slug}@127.0.0.1:${cfg.dev.mysqlPort}/${slug}_dev \\
       MYSQL_ROOT_PASSWORD=${slug}_root_dev REDIS_URL_TEST=redis://127.0.0.1:${cfg.dev.redisTestPort} \\
       npx vitest run --config vitest.integration.config.ts
     (test Redis: docker run -d --name ${slug}-test-redis -p 127.0.0.1:${cfg.dev.redisTestPort}:6379 redis:7-alpine)
  3. First sign-in: node scripts/ops/bootstrap-founder.mjs --email ${cfg.users[0].email} --local
     then pnpm dev -> http://localhost:3000/auth/signin -> /admin.
  4. Going live (GitHub repo + server + DNS/SSL): docs/deploy-runbook.md.
  5. ${ENV_OUT ? `Save ${ENV_OUT} in your password manager, copy it to the server as .env.production, then DELETE the local copy.` : 'Generate .env.production: node scripts/ops/gen-env-production.mjs --out <outside-repo>.'}
  6. Optional AI (DevJock): scripts/devjock/provision-orchestrator.mjs, then sync-mcp-tools --attach after deploy.
`);
