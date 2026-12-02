/**
 * vitest.integration.config.ts
 *
 * Vitest config for DB-bound integration tests. Separate from the default
 * vitest config (which runs only pure-function unit tests in parallel) so
 * the integration suite can:
 *
 *   - Pick up `*.integration.test.ts` files only (default config excludes).
 *   - Run sequentially — every test in this suite hits the same MySQL
 *     instance, so concurrent runs would fight over auto-increment ids
 *     and trigger state.
 *   - Use longer timeouts (60s) — schema reset + migration apply can run
 *     several seconds on a cold container.
 *
 * Invoked via `pnpm test:integration`. Requires DATABASE_URL env to be set
 * (typically to the docker dev container — `mysql://client:client@127.0.0.1:3308/client_dev`).
 *
 * P1-50a session 1: first integration-test consumer. Session 2 will reuse
 * this config for the cross-tenant test harness.
 */

import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    // Mirror the unit-test shims (vitest.config.ts).
    // - `server-only` is a Next.js bundler guard, no-op in Node test runs.
    // - `@/` mirrors `apps/web/tsconfig.json` paths so S111 Server Action
    //   integration tests at `apps/web/app/**\/*.integration.test.ts` can
    //   resolve the action's transitive `@/lib/...` / `@/app/...` imports.
    //   Without this alias, `vi.mock('@/lib/auth-helpers', ...)` in test
    //   files would not match the action's internal import + node would
    //   throw "Cannot find module '@/lib/auth-helpers'" at action load
    //   time. Additive change vs. S109/S110 — DOES NOT alter singleFork,
    //   timeout, or include directives below.
    alias: [
      {
        find: 'server-only',
        replacement: fileURLToPath(new URL('./test-shims/server-only.ts', import.meta.url)),
      },
      {
        find: /^@\/(.*)$/,
        replacement: fileURLToPath(new URL('./apps/web/$1', import.meta.url)),
      },
    ],
  },
  test: {
    // Auth.js and the 2FA clear proof (apps/web/lib/two-factor-clear-proof.ts)
    // need AUTH_SECRET; production always sets one. Fixed, non-secret test value.
    env: { AUTH_SECRET: process.env.AUTH_SECRET ?? 'vitest-auth-secret' },
    include: ['**/*.integration.test.ts'],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      // Worktree fan-out (S48 footgun): stale `.claude/worktrees/*/` snapshots.
      // See vitest.config.ts for the full rationale.
      '**/.claude/**',
    ],
    sequence: { concurrent: false },
    fileParallelism: false,
    pool: 'forks',
    poolOptions: {
      forks: { singleFork: true },
    },
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
