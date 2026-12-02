/**
 * vitest.config.ts
 *
 * Default vitest config for the unit-test suite (`pnpm test`). Pure-function
 * tests only — fast, parallel, no external dependencies.
 *
 * DB-bound integration tests live in `*.integration.test.ts` files and are
 * run via `pnpm test:integration` against vitest.integration.config.ts.
 * They are EXCLUDED here so the default suite stays green without
 * requiring DATABASE_URL or a running MySQL container.
 *
 * S61 added a resolve.alias for `server-only` so vitest can load modules
 * guarded by Next.js's server-only import. The shim is intentionally a
 * no-op — the `server-only` import exists to fail the Next bundler if
 * a module reaches a client component; vitest only ever runs in node, so
 * the guard adds no value at test time but breaks resolution. Same pattern
 * as the official Next.js recipe.
 */

import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  // `jsx: 'automatic'` matches Next.js's runtime so .tsx component tests
  // can render JSX without an explicit `import React` line. Required
  // since S35 (MarkdownProse.test.tsx renders the chat-prose component
  // via renderToStaticMarkup).
  esbuild: {
    jsx: 'automatic',
  },
  resolve: {
    alias: [
      {
        find: 'server-only',
        replacement: fileURLToPath(new URL('./test-shims/server-only.ts', import.meta.url)),
      },
      // S82: @/ alias for apps/web (mirrors apps/web/tsconfig.json paths).
      // Required so route-handler tests can transitively resolve real @/
      // imports the route module pulls in (vs. mocking every @/ path).
      // vi.mock still takes precedence over this alias for explicit mocks.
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
    // Cold-load headroom (S216). Many tests mock `@client/shared` via
    // `importOriginal`, which loads the real barrel's heavy transitive module
    // graph (nodemailer/resend/bullmq/ioredis/web-push/...). On the FIRST test
    // of such a file, that cold esbuild-transform + load can exceed vitest's
    // 5s default under full-suite fork contention (worse on deep/slow worktree
    // paths), timing the first test out and poisoning the rest of its fork. CI
    // (faster Linux runners, suite warm-up) hides it; local full runs surface
    // it. S108 patched this per-file (`vi.setConfig({ testTimeout: 10_000 })`)
    // across the 2FA suite, but as the suite grew 10s stopped being enough.
    // One global default (the integration config already uses 60_000) is the
    // DRY root-cause fix; it raises only the hang ceiling — every assertion
    // still runs, nothing is skipped or weakened.
    testTimeout: 30_000,
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      // Worktree fan-out (S48 footgun): `.claude/worktrees/*/` are stale
      // git-worktree snapshots; vitest discovers them and tries to run their
      // tests against the current root's node_modules, which fails on
      // workspace-alias resolution. Excluding here keeps `pnpm test` green
      // regardless of how many worktrees are sitting on disk.
      '**/.claude/**',
      '**/*.integration.test.ts',
    ],
  },
});
