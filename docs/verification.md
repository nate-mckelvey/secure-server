# Verification toolkit

Commands that check a change end to end without anyone signing in by hand.
Everything except `verify:prod` and `verify:deploy` runs on your machine
against throwaway databases; nothing writes to production.

| Command                            | When                                                | What it proves                                                                                                                              | Time        |
| ---------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `pnpm verify:pre-pr`               | before opening a PR (after committing)              | typecheck (worker tests included) · unit tests · lint · format · scoped tables in sync; flags protected paths and suggests the checks below | ~3 min      |
| `pnpm verify:integration [filter]` | DB helpers, migrations or integration tests changed | the CI-only `*.integration.test.ts` suite, against a throwaway MySQL + Redis                                                                | ~5 min      |
| `pnpm verify:migration`            | a migration was added or changed                    | the newest migration applies, what it changes, and that it is safe to run twice                                                             | ~1 min      |
| `pnpm test:e2e`                    | pages, auth or access rules changed                 | signs in as every role through the real form and opens every admin page                                                                     | ~4 min      |
| `pnpm verify:deploy <pr or sha>`   | after a merge                                       | CI → Deploy Production → migration output → `verify:prod` on the new commit                                                                 | deploy time |
| `pnpm verify:prod`                 | any time                                            | the live site: health and commit, security headers, signed-out gate, redirects, removed routes, AI dormant                                  | ~5 s        |

## Prerequisites

- Docker Desktop running (`verify:integration`, `verify:migration`,
  `test:e2e`). They use `mysql:8.4.9` (the production version) and
  `redis:7-alpine`; pass `--image mysql:8.0.40` to `verify:integration` to
  match CI exactly.
- `pnpm db:up` for `test:e2e` (it builds its own `client_e2e` database in
  that container and leaves `client_dev` alone).
- Google Chrome (`test:e2e` drives the installed Chrome; no browser
  download).
- The `gh` CLI signed in (`verify:deploy`).

## `pnpm test:e2e`

1. `packages/db/e2e-provision.ts` drops and recreates `client_e2e`, runs
   every migration and seed, and adds `e2e-<role>@client-e2e.test` for
   founder, admin, builder, operator and client_user, each with a fresh
   random password. The URL, a per-run `AUTH_SECRET` and the passwords go to
   `e2e/.auth/run.json` (gitignored). It refuses any non-local host.
2. Playwright starts the web app on port 3457 against that database with
   email + password sign-in on and AI off, then runs `e2e/*.e2e.ts`:
   - `auth.setup.e2e.ts` signs each role in through the form and saves the
     session;
   - `admin-pages.e2e.ts` opens the `/admin` hub and every page it links to,
     plus a user detail page, and fails on an HTTP error, an error boundary
     or an uncaught browser error;
   - `access.e2e.ts` checks the role matrix (wide roles reach the hub and
     data streams; members with no department get 404; founder-only pages
     stay founder-only);
   - `signed-out.e2e.ts` checks the sign-in page, the admin gate, the
     old-URL redirects and the uniform wrong-password error.

`E2E_MODE=build pnpm test:e2e` runs `next build` + `next start` instead of
`next dev`: slower to start, but it proves the production bundle compiles.
On failure, `pnpm exec playwright show-report` opens screenshots and traces.

Add a page check by adding its path to `EXTRA_PATHS` in
`e2e/admin-pages.e2e.ts` (pages linked from `/admin` are found
automatically). Add a role rule in `e2e/access.e2e.ts`.

## `pnpm verify:migration`

Rehearses the newest journal entry in a throwaway container: migrates to the
one before it, optionally loads rows, applies the newest through the real
runner (`packages/db/migrate.ts`), prints every column and index it added or
removed, then runs its statements a second time to prove idempotency.

```bash
pnpm verify:migration --seed rows.sql               # rows the migration must handle
pnpm verify:migration --seed rows.sql --expect-fail # a guard must refuse them
```

With `--expect-fail` it also checks the schema is unchanged and the
migration was not recorded, so the next deploy retries it.

## `pnpm verify:deploy` and `pnpm verify:prod`

`verify:deploy 123` (a PR number) or `verify:deploy <sha>` follows CI and
Deploy Production for that commit. If either fails it lists the failed jobs
and GitHub's annotations (a billing block or a flaky `pnpm install` shows up
there) and prints the `gh run rerun <id> --failed` command; it never reruns
anything itself. When the deploy passes it prints the `migrate:` lines and
runs `verify:prod --expect-sha <sha> --wait 180`.

`verify:prod` adds a unique query string to every request because a caching
proxy (such as Varnish on some managed hosts) may cache responses such as
`/api/health`. `--base http://localhost:3457` points
it at any running instance.

## Interactive checks

For a look at a page rather than a pass/fail, run `pnpm dev` and open the
page in a browser, or point a browser-driving tool (for example Claude Code's
browser pane, via a local, gitignored `.claude/launch.json` entry) at the dev
server. The dev server reads `apps/web/.env.local`.
