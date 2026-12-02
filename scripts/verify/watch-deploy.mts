/**
 * scripts/verify/watch-deploy.mts — follow a merge from `main` CI through
 * Deploy Production to the live site.
 *
 * Usage:
 *   pnpm verify:deploy <pr-number | commit-sha>
 *
 *   1. waits for the CI run on that commit and its result;
 *   2. on failure, prints the failed jobs and their annotations (a GitHub
 *      billing block or a flaky install shows up here) and the rerun command;
 *   3. waits for Deploy Production, prints its `migrate:` lines;
 *   4. runs scripts/verify/prod-smoke.mts --expect-sha <sha>.
 *
 * Needs the `gh` CLI signed in. Read-only on GitHub: it never reruns or
 * merges anything itself.
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const target = process.argv[2];
if (!target) {
  console.error('usage: pnpm verify:deploy <pr-number | commit-sha>');
  process.exit(2);
}

function gh(args: string[]): string {
  const res = spawnSync('gh', args, { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`gh ${args.join(' ')}: ${res.stderr.trim()}`);
  return res.stdout.trim();
}

function resolveSha(): string {
  if (/^\d+$/.test(target!)) {
    const pr = JSON.parse(gh(['pr', 'view', target!, '--json', 'state,mergeCommit'])) as {
      state: string;
      mergeCommit: { oid: string } | null;
    };
    if (pr.state !== 'MERGED' || !pr.mergeCommit) {
      throw new Error(`PR #${target} is ${pr.state}, not merged`);
    }
    return pr.mergeCommit.oid;
  }
  return gh(['api', `repos/{owner}/{repo}/commits/${target}`, '--jq', '.sha']);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function findRun(sha: string, workflow: string, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const id = gh([
      'run',
      'list',
      '--commit',
      sha,
      '--workflow',
      workflow,
      '--json',
      'databaseId',
      '--jq',
      '.[0].databaseId',
    ]);
    if (id) return Number(id);
    if (Date.now() > deadline) throw new Error(`no "${workflow}" run for ${sha.slice(0, 7)}`);
    await sleep(10_000);
  }
}

function watch(id: number): boolean {
  const res = spawnSync('gh', ['run', 'watch', String(id), '--exit-status', '--interval', '20'], {
    stdio: 'ignore',
  });
  return res.status === 0;
}

function explainFailure(id: number, workflow: string) {
  const run = JSON.parse(gh(['run', 'view', String(id), '--json', 'jobs,url'])) as {
    url: string;
    jobs: Array<{ name: string; conclusion: string }>;
  };
  console.error(`\n${workflow} failed: ${run.url}`);
  for (const job of run.jobs.filter((j) => j.conclusion !== 'success')) {
    console.error(`  ${job.conclusion.padEnd(10)} ${job.name}`);
  }
  const view = spawnSync('gh', ['run', 'view', String(id)], { encoding: 'utf8' }).stdout;
  // `X <message>` lines are annotations; skip the run header and job rows.
  const notes = [
    ...new Set(view.split('\n').filter((l) => /^\s*X /.test(l) && !/ in \d| · \d+/.test(l))),
  ];
  if (notes.length) console.error(`\nAnnotations:\n${notes.join('\n')}`);
  console.error(`\nRetry only the failed jobs:  gh run rerun ${id} --failed`);
}

async function main(): Promise<number> {
  const sha = resolveSha();
  console.info(`commit ${sha}`);

  const ciId = await findRun(sha, 'CI', 5 * 60_000);
  console.info(`CI run ${ciId} — waiting…`);
  if (!watch(ciId)) {
    explainFailure(ciId, 'CI');
    console.error('Deploy Production only runs after CI passes, so nothing was deployed.');
    return 1;
  }
  console.info('CI passed');

  const deployId = await findRun(sha, 'Deploy Production', 5 * 60_000);
  console.info(`Deploy Production run ${deployId} — waiting…`);
  const deployed = watch(deployId);
  const log = spawnSync('gh', ['run', 'view', String(deployId), '--log'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).stdout;
  const migrateLines = log
    .split('\n')
    .filter((l) => /migrate: |seed: OK|seed: FAILED/.test(l))
    .map((l) => `  ${l.replace(/^.*?\d{4}-\d\d-\d\dT[\d:.]+Z /, '')}`);
  console.info(migrateLines.length ? migrateLines.join('\n') : '  (no migrate lines in the log)');
  if (!deployed) {
    explainFailure(deployId, 'Deploy Production');
    return 1;
  }
  console.info('Deploy Production passed\n');

  const smoke = spawnSync(
    'pnpm',
    [
      'exec',
      'tsx',
      fileURLToPath(new URL('./prod-smoke.mts', import.meta.url)),
      '--expect-sha',
      sha,
      '--wait',
      '180',
    ],
    { stdio: 'inherit', shell: true }
  );
  return smoke.status ?? 1;
}

main().then(
  (code) => process.exit(code),
  (err: Error) => {
    console.error(`verify:deploy: ${err.message}`);
    process.exit(2);
  }
);
