// PM2 ecosystem config
// =====================================================================
// Three processes: client-web (Next.js), client-scheduler (crons) and
// client-worker (BullMQ).
//
// Paths are resolved from __dirname so this file works regardless of the
// Cloudways app slug or master-user home (deploy YAML rsyncs the repo to
// $CLOUDWAYS_APP_PATH; PM2 reads ecosystem.config.js from there).
// =====================================================================

const fs = require('fs');
const path = require('path');
const APP_ROOT = __dirname;
const LOG_DIR = path.join(APP_ROOT, 'logs');

// Runtime env file lives in private_html (sibling of public_html), outside
// the rsync deploy target so deploys don't clobber it. Created/updated via
// SSH + gated by mode 0600. On dev machines the file won't exist; we
// silently skip it.
//
// PM2 6.x does NOT support a built-in `env_file` option (despite some
// online claims) — confirmed by AUTH_SECRET being absent from the spawned
// process env even with that key set. We read the file ourselves at
// config-load time and merge into the `env:` block below. PM2 reads this
// file fresh on every `pm2 startOrReload`, so deploys pick up env changes
// without a manual restart.
//
// To add a new prod env var:
//   ssh <deploy-user>@<your-server-ip> 'cat >> <app-path>/private_html/.env.production'
//   (paste KEY=value, Ctrl+D)
const ENV_FILE = path.resolve(APP_ROOT, '../private_html/.env.production');

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  const lines = fs.readFileSync(file, 'utf-8').split('\n');
  const out = {};
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    // Strip surrounding single or double quotes if present
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

const ENV_FROM_FILE = loadEnvFile(ENV_FILE);

// Deploy workflow stamps the resolved commit SHA into
// apps/web/.next/standalone/.git-sha before rsync. PM2 reads this file
// at config-load time and injects it as GIT_SHA into the spawned process
// env. The /api/health route surfaces it. Soft-fail on absence (dev,
// pre-deploy bootstrap).
function loadGitSha() {
  try {
    const file = path.resolve(APP_ROOT, 'apps/web/.next/standalone/.git-sha');
    const sha = fs.readFileSync(file, 'utf-8').trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}

const GIT_SHA = loadGitSha();

module.exports = {
  apps: [
    // -----------------------------------------------------------------
    // client-web — Next.js app server
    // -----------------------------------------------------------------
    {
      name: 'client-web',
      // Next.js standalone in a monorepo preserves workspace structure:
      // the server entry lives at .next/standalone/apps/web/server.js,
      // and the standalone tree's root holds shared node_modules. Run
      // from the standalone root so module resolution works.
      script: 'apps/web/server.js',
      cwd: path.join(APP_ROOT, 'apps/web/.next/standalone'),
      instances: 1,
      exec_mode: 'fork',
      env: {
        // Spread first so the literal hardcoded values below win on conflict
        // (we never want NODE_ENV or PORT to be overridden by the env file).
        ...ENV_FROM_FILE,
        ...(GIT_SHA ? { GIT_SHA } : {}),
        NODE_ENV: 'production',
        PORT: 3000,
      },
      max_memory_restart: '768M',
      restart_delay: 4000,
      max_restarts: 10,
      min_uptime: '30s',
      watch: false,
      autorestart: true,
      error_file: path.join(LOG_DIR, 'web-error.log'),
      out_file: path.join(LOG_DIR, 'web-out.log'),
      merge_logs: true,
      time: true,
    },

    // -----------------------------------------------------------------
    // client-scheduler — cron host (consolidated schedule). Runs the crons
    // registered in packages/shared/src/scheduled-cron-jobs.ts via
    // node-cron. Loads apps/scheduler/crons.ts.
    //
    // Runtime: tsx-against-source pattern (mirrors client-worker — see the client-worker block below for the
    // full rationale on why `interpreter: bash, script: <tsx-wrapper>,
    // args: index.ts` is the only PM2 shape that works cleanly for
    // workspace-aware TypeScript entry points). Avoids the
    // `apps/scheduler/dist/apps/scheduler/index.js` path-translation
    // footgun the original commented-out compile-based block had.
    //
    // tsx is a regular `dependency` (not devDep) in apps/scheduler/
    // package.json so `pnpm install --prod` keeps it on prod.
    //
    // `instances: 1` is CRITICAL — duplicates would cause double-firing
    // of every cron tick.
    // -----------------------------------------------------------------
    {
      name: 'client-scheduler',
      script: path.join(APP_ROOT, 'apps/scheduler/node_modules/.bin/tsx'),
      args: path.join(APP_ROOT, 'apps/scheduler/index.ts'),
      interpreter: 'bash',
      cwd: APP_ROOT,
      instances: 1,
      exec_mode: 'fork',
      env: {
        ...ENV_FROM_FILE,
        ...(GIT_SHA ? { GIT_SHA } : {}),
        NODE_ENV: 'production',
        TZ: 'America/New_York',
      },
      max_memory_restart: '256M',
      restart_delay: 5000,
      max_restarts: 5,
      min_uptime: '60s',
      autorestart: true,
      error_file: path.join(LOG_DIR, 'scheduler-error.log'),
      out_file: path.join(LOG_DIR, 'scheduler-out.log'),
      merge_logs: true,
      time: true,
    },

    // -----------------------------------------------------------------
    // client-worker — BullMQ background worker
    //
    // Runtime: launched via `tsx` against `index.ts` (NOT a tsc-compiled
    // dist/index.js). Reason: cross-package imports (`@client/shared`,
    // `@client/db`) resolve through pnpm workspace symlinks that point at
    // each package's source `.ts` files (per the packages' `"main":
    // "src/index.ts"`). A `node` runtime against compiled output would
    // fail to load those .ts files at require time. tsx reads them
    // natively via on-the-fly transpilation. The runtime overhead is a
    // one-time ~50ms cold-start; for a long-running worker process the
    // amortized cost is invisible.
    //
    // Dormancy: if `REDIS_URL` is unset on Cloudways, the worker boots
    // into a heartbeat-only mode (logs `worker.dormant.no_redis_url`)
    // and stays alive so PM2 doesn't restart-loop. Setting `REDIS_URL`
    // on the Cloudways panel + `pm2 startOrReload ecosystem.config.js
    // --update-env` reboots into the active BullMQ Worker branch — no
    // code redeploy needed. Mirrors the S61 Resend dormancy pattern.
    //
    // `instances: 1` — a single BullMQ Worker with tunable `concurrency` is
    // the canonical pattern.
    //
    // Picks up env from `private_html/.env.production` via the same
    // loadEnvFile shim as client-web; the literal NODE_ENV below wins on
    // conflict with the file (we never want NODE_ENV overridden).
    // -----------------------------------------------------------------
    {
      name: 'client-worker',
      // tsx runtime via bash. PM2 spawns `bash <script> <args>`. The
      // `script` is pnpm's tsx wrapper — a POSIX shell script that
      // computes its own basedir and execs `node <real-tsx-cli.mjs>
      // "$@"`. bash runs the wrapper, the wrapper execs into node, node
      // runs tsx, tsx loads index.ts via on-the-fly TypeScript
      // transpilation. Same chain produced by `pnpm exec tsx index.ts`.
      //
      // Why this shape (earlier attempts that failed):
      //   #1 (`interpreter: <root>/node_modules/.bin/tsx`) — pnpm doesn't
      //      hoist sub-package bins to root, file didn't exist.
      //   #2 (`script: <apps/worker>/.bin/tsx, args: index.ts`, default
      //      interpreter:node) — Node tried to parse the shell wrapper
      //      as JS and SyntaxError'd on `basedir=$(...)`.
      //   #3 (`interpreter: <apps/worker>/.bin/tsx, script: index.ts`) —
      //      PM2's interpreter resolution mangled the path to tsx.js,
      //      tsx tried to transform itself, failed.
      //   #4 (CURRENT) — `interpreter: bash, script: <tsx-wrapper>,
      //      args: index.ts`. bash runs the wrapper directly (no kernel
      //      shebang dispatch, no Node parsing). Clean.
      //
      // Workspace-local script path because pnpm only puts sub-package
      // bins at apps/worker/node_modules/.bin (NOT root .bin).
      script: path.join(APP_ROOT, 'apps/worker/node_modules/.bin/tsx'),
      args: path.join(APP_ROOT, 'apps/worker/index.ts'),
      interpreter: 'bash',
      cwd: APP_ROOT,
      instances: 1,
      exec_mode: 'fork',
      env: {
        ...ENV_FROM_FILE,
        ...(GIT_SHA ? { GIT_SHA } : {}),
        NODE_ENV: 'production',
      },
      max_memory_restart: '512M',
      restart_delay: 4000,
      max_restarts: 10,
      min_uptime: '30s',
      autorestart: true,
      error_file: path.join(LOG_DIR, 'worker-error.log'),
      out_file: path.join(LOG_DIR, 'worker-out.log'),
      merge_logs: true,
      time: true,
    },
  ],

  deploy: {
    // No PM2 deploy block — deployments handled by GitHub Actions
    // (.github/workflows/deploy-production.yml + deploy-staging.yml).
    // PM2 is invoked via SSH at the end of those workflows.
  },
};
