# Local development guide

Setup and tooling for working on the portal locally.

## Prerequisites

- **Node.js 20.x** via [`nvm`](https://github.com/nvm-sh/nvm) (Linux/macOS) or [`nvm-windows`](https://github.com/coreybutler/nvm-windows). Match the version in `.nvmrc`.
- **pnpm 9+** — `corepack enable && corepack prepare pnpm@9.12.0 --activate`.
- **Git**.
- **Docker Desktop** (for the local MySQL container — see [Database setup](#database-setup) below).

## First-time setup

If you are setting up your own install, run the setup CLI first
([NEW-CLIENT-PORTAL-SOP.md](../NEW-CLIENT-PORTAL-SOP.md) Phase 1). It writes
`apps/web/.env.local` and `packages/db/.env` for you. To work on Secure
Server itself:

```bash
git clone https://github.com/nate-mckelvey/secure-server.git
cd secure-server
pnpm install
pnpm typecheck
pnpm lint
```

## Running the dev server

```bash
pnpm dev
```

(`pnpm dev` is `pnpm --filter @client/web dev`.) The app runs at <http://localhost:3000>.

## Environment variables

Copy `.env.example` at the repo root to `apps/web/.env.local` and fill in the values you need; every variable is explained in `.env.example`, and unset features stay dormant. Generate local keys with `openssl rand -base64 32`. Never commit `.env.local`, and never reuse local keys in production.

Production env lives at `<app-root>/private_html/.env.production` on the server — see [deploy-runbook.md](deploy-runbook.md) and [runbooks/secret-rotation.md](runbooks/secret-rotation.md).

## Database setup

Local development uses MySQL **8.4.9** in a Docker container. The compose file at the repo root brings up a clean instance with one command and matches the connection string in `.env.example`.

### Prerequisites

- **Docker Desktop** for [Windows](https://www.docker.com/products/docker-desktop/) / macOS / Linux.
- WSL 2 backend on Windows (the default — keep it enabled).

### Bring up the database

From the repo root:

```bash
pnpm db:up
```

That runs `docker compose up -d mysql`, starts the container in the background, and creates the `client_dev` database with the credentials from `docker-compose.yml`. The container is named `client-portal-mysql` and binds to `127.0.0.1:3308` only — never to `0.0.0.0`, so it's not reachable from your LAN. (The setup CLI renames these and uses your `dev.mysqlPort`, so several portals can run side by side on one machine.)

First-time bring-up downloads the `mysql:8.4.9` image (~250 MB) and provisions the data volume. Subsequent runs reuse the volume and are nearly instant.

### Connection string

In `apps/web/.env.local` and `packages/db/.env` (migrations and seeds read the latter):

```
DATABASE_URL=mysql://client:client@127.0.0.1:3308/client_dev
```

### Run migrations

```bash
pnpm db:migrate
```

Applies all pending Drizzle migrations from `packages/db/drizzle/` against the running container. The schema source is `packages/db/src/schema/`; schema changes generate new migrations with `pnpm db:generate` (see `CONTRIBUTING.md`).

### Run seeds

```bash
pnpm db:seed
```

Applies the seed modules in `packages/db/seed/`: the initial users from `client.config.json`, the single client tenant, and the default departments (user types).

Seeds are idempotent (`INSERT ... ON DUPLICATE KEY UPDATE` keyed on each table's natural unique key), so re-running them is safe.

To sign in locally before any password exists, run `node scripts/ops/bootstrap-founder.mjs --email <founder-email> --local`; it sets a temporary password on the local database.

### Reset / tear-down

| Task                                  | Command                | Effect                                                                                                         |
| ------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------- |
| Stop container, keep data             | `pnpm db:down`         | Container removed; volume preserved. Bring back up with `pnpm db:up`.                                          |
| Full nuke (drop volume)               | `pnpm db:reset`        | **DATA LOSS.** Drops the named volume and brings up a clean container.                                         |
| Schema-only reset (running container) | `pnpm db:reset:schema` | DROP/CREATE database inside the running container. Localhost-only safety gate. Re-run `pnpm db:migrate` after. |
| Tail container logs                   | `pnpm db:logs`         | Streams the MySQL container log. Ctrl-C to stop.                                                               |

### Production warning

`docker-compose.yml` is **dev-only**. Production MySQL runs on your server and is managed separately. `pnpm db:reset:schema` refuses to run against any non-localhost `DATABASE_URL` (safety gate inside `packages/db/reset.ts`).

### Common issues

- **Port already in use.** Another MySQL is bound to the host port. Stop it (`net stop MySQL80` on Windows, `brew services stop mysql` on macOS) or change the host port in `docker-compose.yml` and your `DATABASE_URL`.
- **WSL 2 named-volume permissions on Windows.** If `pnpm db:up` errors with a permission issue on `/var/lib/mysql`, restart Docker Desktop and try again — first-run can hit a transient WSL 2 mount race.
- **Container starts but `db:migrate` fails to connect.** The healthcheck has a 30-second start-period grace window. If you immediately run migrate after `db:up`, wait 10–20 seconds for the container to finish initialization.

## Tests

| Suite         | Command                                                | Needs                                                      |
| ------------- | ------------------------------------------------------ | ---------------------------------------------------------- |
| Unit (pure)   | `npx vitest run`                                       | nothing                                                    |
| Integration   | `npx vitest run --config vitest.integration.config.ts` | the dev MySQL, `MYSQL_ROOT_PASSWORD`, a test Redis on 6381 |
| Browser (E2E) | `pnpm test:e2e`                                        | see [verification.md](verification.md)                     |

A throwaway test Redis: `docker run -d -p 127.0.0.1:6381:6379 redis:7-alpine`, with `REDIS_URL_TEST=redis://127.0.0.1:6381`.

## Common tasks

| Task                         | Command              |
| ---------------------------- | -------------------- |
| Run the app                  | `pnpm dev`           |
| Typecheck the whole monorepo | `pnpm typecheck`     |
| Lint                         | `pnpm lint`          |
| Format check                 | `pnpm format:check`  |
| Format apply                 | `pnpm format`        |
| All pre-PR gates             | `pnpm verify:pre-pr` |

## Windows-specific notes

- `pnpm --filter @client/web build` (i.e. `next build`) can fail on Windows at the standalone trace-copy phase because of symlink permissions. Typecheck and lint locally and let CI run the build.
- Keep the checkout path short. Long paths plus pnpm's store can exceed MAX_PATH and break vitest ESM resolution; if that happens, reinstall with a short virtual store, for example `pnpm install --virtual-store-dir="D:\pvs"`.
- Write files as UTF-8 without a BOM (see [dev-workflow.md](dev-workflow.md)).
