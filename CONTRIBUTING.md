# Contributing to Secure Server

This is the contributor guide for working on Secure Server (and on portals made from it) — local setup, schema-change workflow, deploy pipeline, and how to debug production. New to the codebase? Read [`README.md`](README.md) first for the project overview, then [`docs/local-dev.md`](docs/local-dev.md) for the local-environment specifics.

## Prerequisites

- Node.js 20.11.0+ (use `nvm` and the bundled `.nvmrc`)
- pnpm 9.12.0 (managed via Corepack: `corepack enable && corepack prepare pnpm@9.12.0 --activate`)
- Git 2.40+
- Docker Desktop (runs the local MySQL 8.4 database)

## Quickstart

```bash
git clone https://github.com/nate-mckelvey/secure-server.git
cd secure-server
pnpm install
cp .env.example apps/web/.env.local
# Fill in the variables you need — see .env.example for the full list
pnpm typecheck
pnpm lint
pnpm dev
```

Before opening a PR, `pnpm verify:pre-pr` runs every CI gate that needs no services. [`docs/verification.md`](docs/verification.md) covers the rest of the toolkit: the integration suite, migration rehearsal, the signed-in browser suite and post-deploy checks.

## Workspace layout

```
apps/
  web/          Next.js 16 — portal UI (/admin, /account, /chat) + API routes
  scheduler/    Cron host (schedule in packages/shared/src/scheduled-cron-jobs.ts)
  worker/       BullMQ background worker

packages/
  db/                   Drizzle ORM + schema + migrations + scoped-tables registry
  shared/               Cross-package utilities: logger, queues, AI provider, spend ceilings, crypto
  scheduler-jobs/       Cron handlers
  workflows/            Workflow packages: manifests, frozen cases, release gate
  ui/                   Shared UI primitives
  eslint-plugin-bobos/  Custom ESLint rules (tenant scope, raw-query guards)

docs/                   Architecture, security, dev workflow
.github/workflows/      CI + deploy pipelines
```

## Branch + commit conventions

- All changes merge to `main` via pull request — no direct pushes. `main` auto-deploys to production, so this is a safety rule, not a style rule: a `.husky/pre-push` guard blocks direct pushes from local clones, only the maintainer merges, and contributors' AI tooling is instructed to never touch `main`. Roles, the full loop, and protected paths: [`docs/dev-workflow.md`](docs/dev-workflow.md).
- AI contributors (Claude Desktop / Claude Code / etc.) additionally follow [`AGENTS.md`](AGENTS.md).
- Commit subject: imperative present tense, ≤72 chars (e.g., `Add tenant scope rule for outreach batches`).
- Squash merges only — keeps `main` history linear.

## Pre-commit hooks (Husky)

Husky runs the following before each commit:

- `lint-staged`:
  - ESLint with `--fix --max-warnings 0` on staged `*.ts` / `*.tsx`
  - Prettier on staged `*.ts` / `*.tsx` / `*.json` / `*.md`
- [`gitleaks protect --staged`](https://github.com/gitleaks/gitleaks) — scans staged hunks for secrets (Stripe / AWS / GitHub / Google API tokens, generic high-entropy strings, etc.). Skips silently if `gitleaks` is not on your PATH; CI runs the full-repo scan on every push and PR (`.github/workflows/gitleaks.yml`) so the hook is just fast local feedback.

  Install for fast local feedback:

  ```bash
  brew install gitleaks       # macOS / Linux
  scoop install gitleaks      # Windows
  # Or grab the binary: https://github.com/gitleaks/gitleaks/releases
  ```

If a hook fails, fix the underlying issue rather than bypassing with `--no-verify`. Secrets caught by gitleaks must be **rotated, not just removed from the diff** — see [`docs/runbooks/secret-rotation.md`](./docs/runbooks/secret-rotation.md).

## Security scans in CI

- **Gitleaks** — secret scan, blocking on PRs. Runs against full git history on push to main + weekly cron.
- **Dependabot** — weekly Monday updates for npm + GitHub Actions (`.github/dependabot.yml`).

## Schema changes

The DB layer is Drizzle ORM against MySQL 8.4.9. Any schema change goes through three artifacts: a Drizzle schema file, a generated migration, and a regenerated scoped-tables registry. CI fails if any one of those is out of sync with the others.

### 1. Edit or add a schema file

Schemas live at `packages/db/src/schema/<table>.ts`, one file per table. Add the table's export to `packages/db/src/schema/index.ts`.

Every table declaration **must** have a JSDoc tenant-scope annotation directly above the `mysqlTable(...)` call. The annotation drives `scoped-tables.json` (used by the `eslint-plugin-bobos` rules) and the runtime tenant-scope checks. Valid scopes:

| Scope                      | Meaning                                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------------------------- |
| `client`                   | Tenant-scoped via `tenant_id` (FK → `clients.id`); the default for client-owned data                 |
| `user`                     | Scoped to a single user, not a tenant (e.g. `user_sessions`, `agent_auth_keys`)                      |
| `inherited parent=<table>` | Tenant scope inherited via FK to a parent table (e.g. `chat_messages` inherits from `chat_sessions`) |
| `admin-context`            | Cross-tenant by design; reads must go through `adminScopedQuery(reason, fn)`                         |
| `platform`                 | Operator-owned reference data, no tenant filter                                                      |

Example:

```ts
/**
 * @TenantScoped client
 */
export const someTable = mysqlTable('some_table', { ... });
```

> **Footgun:** the parser in `packages/db/build-scoped-tables.ts` matches the `@TenantScoped <scope>` regex inside every JSDoc block, including file-header prose. If a header comment mentions the literal annotation string, the parser will fall over. Use phrasings like "TenantScoped-client annotation" in prose; reserve the literal form for the annotation directly above `mysqlTable(...)`.

### 2. Generate the migration

```bash
pnpm db:generate -- --name=<descriptive_name>
```

Drizzle writes a numbered SQL file to `packages/db/drizzle/` plus the snapshot in `packages/db/drizzle/meta/`. Inspect the generated SQL — drizzle-kit is conservative but not omniscient, especially around enum changes, FK ordering, and column renames (it'll see drops + adds). Hand-edit the SQL when needed.

### 3. Regenerate scoped-tables.json

```bash
pnpm db:scoped-tables
```

CI runs the same command and diffs the result; any drift fails the build. Re-run this **after** `pnpm format`, because prettier may shift line numbers that the parser anchors to.

### 4. Smoke locally

```bash
pnpm db:reset && pnpm db:migrate && pnpm db:seed
```

`db:reset` is gated to `localhost` / `127.0.0.1` — it'll refuse to run against any non-local `DATABASE_URL`. After the smoke, exercise inserts/selects against the changed tables to confirm enum round-tripping, JSON column behavior, FK constraints, and `ON DELETE` semantics.

`pnpm verify:migration` rehearses the newest migration in a throwaway container: it prints the columns and indexes it changes and proves a second run is a no-op. `--seed rows.sql` loads data first, and `--expect-fail` checks that a guard refuses it.

### 5. Add seeds if needed

Reference / catalog data goes in `packages/db/seed/<NNNN>_<name>.ts`, exported as a function with signature `(db: SeedDb) => Promise<{ table: string; attempted: number }>`, and registered in the `MODULES` array in `packages/db/seed.ts`. Use `INSERT ... ON DUPLICATE KEY UPDATE` so re-running on every deploy is safe.

## Tenant-scope ESLint rules

`eslint-plugin-bobos` ships three rules that fire on every `pnpm lint`. They read `packages/db/scoped-tables.json` to know which tables need tenant-isolation enforcement and what kind. See [`packages/eslint-plugin-bobos/README.md`](packages/eslint-plugin-bobos/README.md) for the full reference.

| Rule                                 | Catches                                                                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bobos/require-tenant-scope`         | `db.select()…from(<table>)` / `db.update(<table>)` / `db.delete(<table>)` against scoped tables without the required tenant filter.                                       |
| `bobos/no-raw-query-on-scoped-table` | Raw SQL (`db.execute(sql\`…\`)`, `sql.raw('…')`, `pool.query('…')`, bare `` sql`…` ``) that names a non-platform scoped table.                                            |
| `bobos/scoped-tables-in-sync`        | Schema files whose `@TenantScoped` annotation has drifted from `scoped-tables.json`. (CI also runs `pnpm db:scoped-tables --check`; this rule is a fast inline reminder.) |

INSERTs are exempt by `require-tenant-scope` — they ADD a tenant-keyed row rather than bypassing isolation, and DB-level NOT NULL constraints catch missing keys at runtime. `adminScopedQuery(reason, fn)` is the audited bypass for cross-tenant SELECT/UPDATE/DELETE; the rule recognizes both the `apps/web/lib/audit-log` flavor (string `reason`) and the `packages/shared/src/admin` flavor (`{ reason, tenant_id? }`) and treats anything in the callback body as exempt.

The plugin lives at [`packages/eslint-plugin-bobos/`](packages/eslint-plugin-bobos/); rules are at `rules/<name>.js`. Plugin tests run via `pnpm --filter eslint-plugin-bobos test` (Vitest + ESLint's `RuleTester`, with fixture entries injected via `_setCacheForTest()` so tests don't depend on the live `scoped-tables.json`).

## Auth.js v5 + Drizzle adapter

`apps/web/auth.config.ts` holds the Edge-safe subset (providers, session config, callbacks, pages, `trustHost`); `apps/web/auth.ts` adds the node-runtime parts (adapter, events, logger). `apps/web/middleware.ts` imports `auth.config.ts` only — pulling Node-only deps into the Edge bundle would break `next build`.

The session strategy is **JWT with the `@auth/drizzle-adapter` wired alongside** (the documented hybrid mode). On first sign-in the adapter writes rows to `users`, `accounts`, and (when email magic-links land) `verification_tokens`; the JWT cookie carries the session itself. The `user_sessions` table is part of the adapter contract and lives in the schema, but is NOT written to in this mode.

Why hybrid (not `session.strategy: 'database'`)? The Edge middleware calls `auth(...)` on every request; database-strategy validation requires the adapter, which is node-only (mysql2). Flipping the strategy would either re-introduce the mysql2 edge-bundle regression the S10 split was designed to fix, or require moving session validation out of the Edge middleware (a Phase 1+ refactor).

`apps/web/auth-adapter.ts` constructs the adapter lazily — `DrizzleAdapter()` performs `is(db, MySqlDatabase)` brand-checking, which fails against the `@client/db` Proxy (the Proxy binds methods, breaking the constructor walk inside drizzle-orm's `is()`). The wrapper resolves this by calling `getRawDb()` (a narrow escape hatch on `@client/db`) at first adapter method access — both the brand check and the pool init happen lazily at request time, preserving the existing build-time-safety contract.

## Deploy pipeline

`main` is the production branch. Pushes to `main` that pass CI auto-deploy to <https://portal.example.com> via `.github/workflows/deploy-production.yml` (a green no-op until the deploy secrets are configured). There is no staging environment yet (the `deploy-staging.yml` workflow is a deferred stub).

### What runs in CI

- **CI** (`.github/workflows/ci.yml`) — install, typecheck, lint, format check, scoped-tables drift check, unit tests.
- **Gitleaks** (`.github/workflows/gitleaks.yml`) — full-history secret scan on push and weekly cron.

A green CI run gates Deploy Production via `workflow_run`. Manual `workflow_dispatch` is also allowed for emergency rollbacks.

### What runs at deploy time

1. **Preflight** — verify the triggering CI run was successful (or skip the check on manual dispatch).
2. **Build** — `pnpm install --frozen-lockfile` + `pnpm build` (Next.js 16 standalone). Sentry source maps uploaded if `SENTRY_AUTH_TOKEN` is set.
3. **Static asset copy** — Next.js standalone deliberately omits `public/` and `.next/static/`; the workflow copies them in.
4. **Pre-deploy backup** — take a manual Cloudways panel snapshot before any schema-mutating deploy (there is no automated backup step in the workflow).
5. **Rsync to Cloudways** — copies the build artifacts to `applications/<app>/public_html/`. Excludes `.env*`, `node_modules`, `.git`, `.github`.
6. **Remote install + migrate + seed + reload** (single SSH block):
   - `pnpm install --frozen-lockfile --prod`
   - Source `../private_html/.env.production` (sibling of `public_html`, OUTSIDE the rsync target — never clobbered).
   - `pnpm db:migrate` if any `.sql` files exist under `packages/db/drizzle/`.
   - `pnpm db:seed` if `packages/db/seed.ts` and `seed/*.ts` exist.
   - `pm2 reload ecosystem.config.js --update-env` + `pm2 save`.
7. **Smoke test** — curl `/api/health` up to 10 times with cache-busting query string until it returns 200.
8. **Sentry release tag** — `sentry-cli releases new` + `set-commits --auto` + `finalize` + `deploys ... new -e production`.

### Rollback

There is no automatic rollback. Two safe paths:

- **Code rollback** — find the last-known-good commit, `git revert` the bad commit on a fresh branch, push to `main`, let CI + Deploy redeploy that point. Keeps history forward-only and re-uses the proven pipeline.
- **DB rollback** — restore from the most recent Cloudways snapshot via the Cloudways panel. Migrations are NOT auto-reversed by drizzle-kit; if a schema change needs undoing, write a forward-fixing migration.

> **Never** force-push or rewrite `main` to undo a deploy. The Sentry release log + `__drizzle_migrations` ledger become inconsistent with the source if you do.

### Cloudways layout

- Server: your Cloudways (or similar) server. App user: the per-app system user the host assigns when the app is created; SSH as the server master user. Exact values live in the repo's GitHub secrets and your password manager.
- App root: `applications/<app>/`. Code rsyncs into `public_html/`. Runtime env at `private_html/.env.production` (perms `0600`, group-writable for the rsync user).
- Node managed via per-user `nvm` at `~/.nvm`. Non-interactive SSH does NOT source `~/.profile` — every remote command in the workflow sources `nvm.sh` explicitly.
- PM2 ecosystem config at the repo root (`ecosystem.config.js`). The runtime entry is the standalone server nested at `apps/web/server.js` per the monorepo standalone path.

## Production debugging

### Health check

```bash
curl "https://portal.example.com/api/health?cb=$(date +%s)"
```

Varnish caches `/api/health`, so always add a unique query string. `pnpm verify:prod` runs this and the other signed-out checks, and `pnpm verify:deploy <pr>` follows a merge through CI and the deploy to them.

Returns JSON with `status`, `checks.db` (the runtime DB connectivity probe), `environment`, and `gitSha`. The `db: "ok"` field confirms the lazy-init Drizzle pool is reachable from the running Next.js process. A `db` value other than `"ok"` is the first signal that the runtime can't connect — check that `private_html/.env.production` has `DATABASE_URL` and that PM2 was reloaded with `--update-env` so it picked up env changes.

### Sentry

- Web app DSN configured via `NEXT_PUBLIC_SENTRY_DSN`; environment tagged `production`.
- Releases tagged by deploy SHA (see deploy pipeline step 8); use the release dropdown in Sentry to scope errors to the suspected version.
- The `audit-log` and `security-alerts` libs both capture exceptions with `component=audit-log` / `component=security-alerts` tags so audit-pipeline failures don't break callers — but they also don't fail the request. Check Sentry for those tags before assuming "no audit row" means "the action didn't happen."

### Audit log

`audit_log` is the durable record for high-risk actions: auth events, admin-context bypasses, secret rotations, cross-tenant exports, the deploy-time `admin.seed` row. Useful queries (run via `mysql` shell on Cloudways or a tunneled local client):

```sql
-- All admin-context bypasses in the last 24 hours
SELECT id, action_type, actor_user_id, target_type, target_id, audit_reason, created_at
FROM audit_log
WHERE action_type LIKE 'admin.%'
  AND created_at > NOW() - INTERVAL 1 DAY
ORDER BY created_at DESC;

-- Sign-in success trail for a specific user
SELECT id, payload_json, created_at
FROM audit_log
WHERE action_type = 'auth.signin_success' AND actor_user_id = ?
ORDER BY created_at DESC LIMIT 50;

-- Most recent deploy seed run (sanity-check that the deploy actually ran the seed step)
SELECT id, payload_json, created_at
FROM audit_log
WHERE action_type = 'admin.seed'
ORDER BY created_at DESC LIMIT 5;
```

`payload_json` is free-form per action type; see `packages/db/src/schema/audit_log.ts` for the taxonomy. Rows older than 30 days have PII fields nulled by the `daily_audit_log_redaction` cron (lands Phase 1.5).

### Security events

`security_events` is the alert queue: high/critical rows trigger an email via `apps/web/lib/security-alerts.ts` and set `alerted_at` on success. Three Sentry stage tags (`stage: insert | mail | alerted_at`) make failures diagnosable in Sentry. Query patterns mirror the audit_log examples above.

### PM2

```bash
ssh -i ~/.ssh/<deploy-key> <master-user>@<server-ip>
pm2 list                           # processes + uptime
pm2 logs client-web --lines 200   # tail the app log
pm2 reload ecosystem.config.js --update-env   # reload after env change
```

> **PM2 footgun:** `pm2 reload ecosystem.config.js --update-env` silently keeps stale env unless cwd has the config file. Always `cd "$DEPLOY_PATH"` first, or use the absolute path.

## More

Workflow / branching / release cadence: [`docs/dev-workflow.md`](docs/dev-workflow.md). Verification toolkit: [`docs/verification.md`](docs/verification.md). Architecture and tenant isolation: [`docs/architecture.md`](docs/architecture.md), [`docs/tenant-isolation.md`](docs/tenant-isolation.md). Operational runbooks: [`docs/runbooks/`](docs/runbooks/).
