/**
 * playwright.config.ts — local browser suite (`pnpm test:e2e`).
 *
 * `pnpm test:e2e` first runs packages/db/e2e-provision.ts (fresh
 * `client_e2e` database, one user per role, e2e/.auth/run.json), then this
 * config starts the web app on E2E_PORT against that database and drives it
 * with the installed Chrome. Nothing here touches production.
 *
 *   E2E_MODE=build   next build + next start instead of next dev (slower to
 *                    start, faster pages, proves the production bundle).
 *   E2E_PORT         default 3457 (3000 / 3456 are the interactive dev ports).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { defineConfig } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT ?? 3457);
const BASE_URL = `http://localhost:${PORT}`;
const RUN_FILE = resolve(__dirname, 'e2e', '.auth', 'run.json');

interface RunFile {
  databaseUrl: string;
  authSecret: string;
}

function readRunFile(): RunFile {
  try {
    return JSON.parse(readFileSync(RUN_FILE, 'utf8')) as RunFile;
  } catch {
    throw new Error('e2e/.auth/run.json missing — run `pnpm test:e2e` (it provisions first).');
  }
}

const run = readRunFile();
const webCommand =
  process.env.E2E_MODE === 'build'
    ? `pnpm --filter @client/web build && pnpm --filter @client/web exec next start -p ${PORT}`
    : `pnpm --filter @client/web exec next dev --webpack -p ${PORT}`;

export default defineConfig({
  testDir: 'e2e',
  testMatch: '**/*.e2e.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // next dev compiles each route on first visit; give that room.
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: BASE_URL,
    channel: 'chrome',
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'setup', testMatch: '**/auth.setup.e2e.ts' },
    { name: 'app', dependencies: ['setup'], testIgnore: '**/auth.setup.e2e.ts' },
  ],
  webServer: {
    command: webCommand,
    url: `${BASE_URL}/auth/signin`,
    reuseExistingServer: false,
    timeout: 600_000,
    stdout: 'ignore',
    stderr: 'pipe',
    env: {
      DATABASE_URL: run.databaseUrl,
      AUTH_SECRET: run.authSecret,
      AUTH_URL: BASE_URL,
      AUTH_TRUST_HOST: 'true',
      NEXT_PUBLIC_SITE_URL: BASE_URL,
      CREDENTIALS_LOGIN_ENABLED: '1',
      AI_PROVIDER: '',
      REDIS_URL: '',
    },
  },
});
