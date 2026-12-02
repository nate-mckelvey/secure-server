# Setup guide — installing Secure Server for your business

This guide takes you from a fresh copy of Secure Server to a running portal
on your own server and domain. It is written in the order you do the work.
Steps marked **(optional)** can be skipped; the portal works fully without
them.

What you end up with: an invite-only portal at your domain with 2FA, roles
and departments, an admin area, the audit log and security events, the
encrypted integration-credential vault, the workflow-package framework (with
the `invoice-check` example), and the builder MCP endpoint. The AI chat
orchestrator is **off by default** (`AI_PROVIDER=none`) and can be turned on
later with DevJock (step 20).

Throughout, `portal.example.com`, `Example Client`, `Client Portal`,
`support@example.com`, the `@client/` npm scope and the `client-*` PM2 names
are placeholders that the setup CLI replaces with your own values.

**You will need:**

- Node 20.11+ (the server uses 20.18.0 via nvm), pnpm 9 (via corepack), git,
  and Docker (for the local dev database).
- A Linux server you can SSH into, with Apache (with `mod_proxy_http`) or
  Nginx in front of Node, MySQL 8 and a domain you control. The included
  deploy workflow targets a Cloudways-style managed server (one app folder
  with `public_html/` for code and `private_html/` for the env file); any
  server with the same layout works.
- A GitHub repository for your copy (the deploy pipeline is GitHub Actions).
- A password manager for the generated secrets.

---

## Phase 0 — Server

1. **Pick the server.** Note its Node, MySQL and Apache/Nginx versions, and
   its disk and RAM headroom. One server can host the portal next to other
   apps, as long as nothing else binds port 3000 (`ss -tlnp | grep 3000`
   should be empty).
2. **Back up first** if the server already runs anything: `mysqldump` every
   database and archive the app files, then store copies off the server.
   Do this before any other change.
3. **Create the app.** Give the portal its own app folder, MySQL database
   and system user. The deploy workflow expects:
   - code at `<app-root>/public_html/` (the rsync target), and
   - the runtime env at `<app-root>/private_html/.env.production`, outside
     the webroot (read by `ecosystem.config.js` and the deploy's migrate
     step).

   On Apache, the repo's `.htaccess` proxies requests to Node on
   `127.0.0.1:3000`; this needs `mod_proxy_http` and `mod_headers`. On a
   Cloudways-style server (example), create a Custom App, set
   **WebStack: Hybrid (Apache)** so `.htaccess` is honoured, and ask support
   to enable `proxy_http` if it is not already on. On Nginx, write the
   equivalent `proxy_pass` block yourself.

4. **DNS and TLS.** Point an A record for your portal domain at the server
   and issue a certificate (for example Let's Encrypt). See
   [docs/dns-ssl-setup.md](docs/dns-ssl-setup.md).
5. **Runtime.** As the app's SSH user, install nvm, Node 20.18.0, pnpm and
   PM2, and make PM2 restart after a reboot — see
   [docs/deploy-runbook.md](docs/deploy-runbook.md) §2 and
   [docs/runbooks/pm2-startup-on-reboot.md](docs/runbooks/pm2-startup-on-reboot.md).
   Then check the server from your machine:

   ```bash
   scripts/ops/preflight-server.sh <ssh-user>@<your-server-ip> ~/.ssh/portal_deploy <app-root>/public_html
   ```

   It checks keyed SSH, `mod_proxy_http`, nvm Node 20, pnpm, PM2, the
   `@reboot` cron and the env file, and prints a fix next to every failure.

## Phase 1 — Your own copy of the repo

> **Automated.** Steps 6–10 and the first two gates of step 11 are one
> command, driven by a filled-in config file:
>
> ```bash
> node scripts/new-client/new-client.mjs --config acme.config.json --dest D:/acme-portal
> ```
>
> Start from this repo's `client.config.json` and fill in your identity
> (`client.name`, `client.slug`, `client.npmScope`,
> `client.primaryContactEmail`, `portal.productName`, `portal.domain`), your
> initial `users[]`, `dev.mysqlPort` and `dev.redisTestPort`, `pm2Prefix` and
> `mcpBearerEnvVar`. Run it from the Secure Server checkout. Keep `--dest`
> short: long base paths break vitest ESM resolution on Windows (MAX_PATH).
> Add `--env-out <path-outside-repo>` to generate `.env.production` in the
> same run (see step 16). `--skip-install` stops after the copy, rename and
> git steps; `--skip-gates` installs but skips typecheck and tests.
>
> The steps below describe what the CLI does, for reference and for
> auditing a run.

6. **Copy, not clone.** Your repo starts without this repo's git history.
   The CLI copies everything except `node_modules`, `.git`, `.next`,
   `.claude`, `dist`, `.turbo`, `coverage` and every `.env*` other than
   `.env.example`, checks that no secret files came along, then runs
   `git init -b main`, commits, and tags `fork-baseline`.
7. **Rename.** It replaces the placeholder tokens, most specific first, in
   UTF-8 without a BOM: `client-portal` → `<slug>-portal`, `@client/` →
   `<npmScope>/`, `client-web` / `client-worker` / `client-scheduler` →
   `<pm2Prefix>-*`, `CLIENT_MCP_BEARER_TOKEN` → your `mcpBearerEnvVar`,
   `portal.example.com` → your domain, `support@example.com` → your contact
   email, `Example Client` / `Client Portal` → your names, and the dev ports
   3308 / 6381 → your `dev.*` ports. Your config is written to
   `client.config.json`.
8. **Your configuration points.** `client.config.json` holds identity,
   initial users, dev ports, chat access (`chat.enabledForRoles`), spend
   ceilings and the optional DevJock coordinates; the seeds and scripts read
   it directly. Places in the code you are expected to change are marked
   `[CLIENT]` — find them with `git grep -n "\[CLIENT\]"`. They include:
   - `apps/web/lib/admin/connection-providers.ts` — your integrations
   - `apps/web/lib/mcp/manifest.ts` — integration tools for the AI agent
   - `apps/web/lib/chat/resolve-orchestrator.ts` — the default orchestrator identity
   - `apps/web/components/portal-header.tsx` — the brand in the header
9. **Local database.** `docker-compose.yml` runs MySQL 8.4 on
   `127.0.0.1:<dev.mysqlPort>` (loopback only). The CLI writes
   `apps/web/.env.local` and `packages/db/.env` with the matching
   `DATABASE_URL` and fresh local-only keys. Then:

   ```bash
   pnpm db:up && pnpm db:migrate && pnpm db:seed
   ```

   Migrations live in `packages/db/drizzle/` and run in order. See
   [docs/local-dev.md](docs/local-dev.md) for the rest of the local setup.

10. **Initial users.** `users[]` in `client.config.json` is upserted by
    email when the seed runs (use role `founder` for the people who run the
    portal). No passwords are seeded. Users sign in with Google OAuth (if
    configured) or with a password a founder sets at `/admin/users`
    (`CREDENTIALS_LOGIN_ENABLED=1`, the default). For the very first
    sign-in, before anyone can set passwords, use the bootstrap script:

    ```bash
    node scripts/ops/bootstrap-founder.mjs --email founder@example.com --local
    ```

    Then `pnpm dev`, open `http://localhost:3000/auth/signin`, sign in, and
    go to `/admin`.

11. **Gates** (all must pass before you deploy; the CLI runs the first two):
    - `pnpm typecheck`
    - `npx vitest run` — the pure suite
    - `npx vitest run --config vitest.integration.config.ts` — the
      database-backed suite. It needs `DATABASE_URL`, `MYSQL_ROOT_PASSWORD`
      and `REDIS_URL_TEST` (a throwaway Redis:
      `docker run -d -p 127.0.0.1:<dev.redisTestPort>:6379 redis:7-alpine`).
      The CLI prints the exact command at the end of its run.
    - A browser walk: sign in → `/admin` → `/admin/users` →
      `/admin/invoice-check`.

    `pnpm verify:pre-pr` and the other `verify:*` scripts are described in
    [docs/verification.md](docs/verification.md).

## Phase 2 — Extending the portal

12. **Integrations.** Declare each provider in
    `apps/web/lib/admin/connection-providers.ts`. Credentials are saved in
    the encrypted vault at `/admin/connections` (needs
    `CLIENT_CONNECTIONS_ENCRYPTION_KEY`). See
    [docs/runbooks/client-connections-substrate.md](docs/runbooks/client-connections-substrate.md).
13. **Agent tools (only if you will turn AI on).** Expose read tools to the
    orchestrator through the `/api/mcp` tool registry: a spec in
    `apps/web/lib/mcp/manifest.ts`, a handler in `apps/web/lib/mcp/handlers/`
    and a case in `apps/web/lib/mcp/dispatch.ts`. Handlers must **fail
    closed**: return a structured `not_connected` / `auth_failed` status
    when a credential is missing, never a made-up result. Regenerate the
    manifest with
    `pnpm --filter @client/web tsx scripts/dump-mcp-manifest.mts`.
    Registering the tools in DevJock is step 21.
14. **Workflows.** Copy the `invoice-check` package to add your own; see
    [docs/workflow-packages.md](docs/workflow-packages.md).
15. **Departments.** Departments are user types, managed at
    `/admin/user-types`; workflows are tagged with them in
    `apps/web/lib/access-model.ts`.

## Phase 3 — Deploy and go live

16. **Production env.** Generate `.env.production` with fresh secrets
    (`AUTH_SECRET`, `TOTP_ENCRYPTION_KEY`,
    `CLIENT_CONNECTIONS_ENCRYPTION_KEY`, the MCP bearer, a VAPID key pair)
    and `<FILL:...>` placeholders for values only you have (database URL,
    Google OAuth client, email provider, Redis, Sentry, Turnstile, DevJock):

    ```bash
    node scripts/ops/gen-env-production.mjs --out <path-outside-the-repo>
    ```

    The script refuses to write inside the repo. Save the secrets in your
    password manager, fill the placeholders (delete the lines for features
    you don't use), copy the file to `<app-root>/private_html/.env.production`
    with mode 600, then **delete the local copy**. Never commit it. Each
    variable is explained in `.env.example`.

17. **GitHub repo and deploy secrets.** Create a **private** GitHub repo,
    add it as `origin` and push `main`. Create a deploy key pair
    (`ssh-keygen -t ed25519 -f ~/.ssh/portal_deploy -N ""`), add the public
    key to the server user's `~/.ssh/authorized_keys` (or your host's panel),
    and set the repo secrets with the stdin-piped helper:

    ```bash
    scripts/ops/set-deploy-secrets.sh <your-server-ip> <ssh-user> <app-root>/public_html ~/.ssh/portal_deploy
    ```

    It sets `CLOUDWAYS_HOST`, `CLOUDWAYS_USER`, `CLOUDWAYS_APP_PATH` and
    `CLOUDWAYS_SSH_KEY` (the names come from the example target; they work
    for any SSH server). Until `CLOUDWAYS_HOST` is set, the deploy workflow
    is a green no-op, so it is safe to push first. Optional secrets:
    `SENTRY_AUTH_TOKEN` / `SENTRY_ORG` / `SENTRY_PROJECT` /
    `NEXT_PUBLIC_SENTRY_DSN`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`.

    The workflow reads your domain from `client.config.json` at run time.
    Before the first deploy, sweep for leftover placeholders:
    `git grep -n -e "portal.example.com" -e "Example Client"` should return
    only intentional examples.

18. **First deploy.** Actions → **Deploy Production → Run workflow** (or
    merge to `main` with CI green). The pipeline builds the standalone app,
    rsyncs it, runs `pnpm install --prod`, migrations and seeds, starts or
    reloads the PM2 processes, and smoke-tests `/api/health`. Full
    walkthrough: [docs/deploy-runbook.md](docs/deploy-runbook.md).
19. **First sign-in and smoke test.**
    - `curl -s https://<your-domain>/api/health` returns `status: ok`,
      `checks.db: "ok"` and the deployed `gitSha`, over valid TLS.
    - If no Google OAuth client exists yet, run
      `node scripts/ops/bootstrap-founder.mjs --email <founder-email>` and
      run the SQL it prints against the production database over SSH. The
      password never leaves your machine; only its bcrypt hash does.
    - Sign in, enroll 2FA, change the temporary password at
      `/account/security`, and open `/admin`.

## Phase 4 — AI orchestrator (optional, DevJock)

Skip this phase if you don't want AI. Everything above works without it.

20. **Provision the orchestrator agent.** You need your own DevJock
    workspace (created in DevJock; pass an existing id) and a DevJock bearer
    token. Then:

    ```bash
    DEVJOCK_BEARER_TOKEN=… node scripts/devjock/provision-orchestrator.mjs --workspace <workspace-id> --smoke
    ```

    The script looks up every id it needs live (prompt categories, models,
    statuses, the workspace) rather than trusting values from a doc. It
    creates the purpose and workflow prompts from the templates in
    `scripts/devjock/prompts/`, the agent, a maintainer task, and writes the
    resulting ids back into `client.config.json`. `--dry` prints the plan
    without writing; `--model <query>` picks a different model. Refine the
    prompts afterwards — the templates are a starting point.

    **Per-department agents (optional).** `/chat` routes each user by their
    user type. A type with its own agent id talks to that agent; others use
    the portal default. The agent's prompts and attached tools are that
    department's access boundary, so give each one only its own tools:

    ```bash
    DEVJOCK_BEARER_TOKEN=… node scripts/devjock/provision-orchestrator.mjs --workspace <workspace-id> --type accounting
    ```

    Paste the printed agent id into the type's form at `/admin/user-types`.

21. **Register the portal's tools (after deploy).** In the DevJock admin UI,
    add a workspace-scoped bearer credential for the portal's MCP server
    whose value is your `CLIENT_MCP_BEARER_TOKEN` (there is no API for this
    step). Then:

    ```bash
    DEVJOCK_BEARER_TOKEN=… DEVJOCK_WORKSPACE_ID=<workspace-id> DEVJOCK_ORCHESTRATOR_AGENT_ID=<agent-id> \
      node scripts/devjock/sync-mcp-tools.mjs --attach
    ```

    Do this only once the portal is publicly reachable — DevJock cannot
    reach `localhost`. `scripts/smoke-mcp.mts` can probe `/api/mcp` with the
    bearer.

22. **Turn AI on.** In `.env.production` set `AI_PROVIDER=devjock`,
    `DEVJOCK_BEARER_TOKEN`, `DEVJOCK_PLATFORM_WORKSPACE_ID` and
    `DEVJOCK_ORCHESTRATOR_AGENT_ID`, then restart the PM2 processes. Decide
    who may use `/chat` with `chat.enabledForRoles` in `client.config.json`
    (founders only by default) and set spend ceilings in `spendCeilings`.
    Details: [docs/devjock-orchestrator.md](docs/devjock-orchestrator.md).

## Post-launch checklist

- [ ] Every founder has signed in and enrolled 2FA
- [ ] The audit log shows the sign-in events
- [ ] `/admin/scheduler-crons` lists the scheduler's crons as healthy
- [ ] Server-level backups are scheduled
- [ ] PM2 comes back after a reboot ([runbook](docs/runbooks/pm2-startup-on-reboot.md))
- [ ] (Optional, AI on) Expected agent config pinned with
      `node scripts/devjock/pin-expected-config.mjs` (commit the
      `client.config.json` change) and the weekly tripwire armed with
      `ENABLE_CONFIG_DRIFT_CHECK=1` — see
      [docs/runbooks/config-drift-check.md](docs/runbooks/config-drift-check.md)
- [ ] Secret rotation procedures read and scheduled — see
      [docs/runbooks/secret-rotation.md](docs/runbooks/secret-rotation.md)
- [ ] If you reused a server with other apps on it: once they are retired,
      remove them and rotate all server, database, SSH and panel credentials
