# Secure Server

A self-hosted, security-hardened business portal you can make your own: sign-in
with strong two-factor authentication, an admin area for users, departments and
audit trails, an encrypted vault for integration credentials, background jobs,
and a framework for adding your own business workflows — each released to the
right department only after it passes its test cases and a second person signs
off.

It is a pnpm monorepo: a Next.js web app, a cron scheduler and a background
worker, on MySQL with a Drizzle-managed schema and app-layer tenant isolation.
AI features are built in but **off by default**.

> **New to this? Let an AI assistant do the setup.** Open
> [`INSTALL-WITH-AI.txt`](INSTALL-WITH-AI.txt), copy all of it into Claude Code
> (or another coding assistant that can run commands on your computer), and it
> will walk you through installing everything, step by step.

## What you get

- **Sign-in and account security**: Auth.js v5. Email + password (admin-set),
  optional Google sign-in, and the full 2FA suite: authenticator-app codes
  (TOTP), recovery codes, passkeys / hardware keys, push approval, email
  codes and trusted devices. 30-day absolute sessions, forced re-auth for
  sensitive actions, account lockout, soft delete and GDPR erasure.
- **Admin area** (`/admin`): users, roles and departments; company account;
  integration connections (credentials encrypted at rest); builder API keys;
  audit log; security events; production health; queues (live and dead
  letters); scheduler crons; approvals; workflow feedback.
- **Workflow packages**: a way to add business processes as code, with a
  manifest, written rules, frozen test cases, a release gate and two-person
  promotion sign-off. Ships with one small example — an invoice total check
  at `/admin/invoice-check` — to copy from.
- **Background work**: a cron scheduler (token clean-up, daily audit-log PII
  redaction, health roll-up, config drift check) and a BullMQ worker.
- **Security baseline**: tenant-scope rules enforced by custom ESLint rules
  and CI, a strict Content Security Policy, rate limits, Cloudflare Turnstile
  on public forms, structured `audit_log` and `security_events` tables with
  email alerts, secret scanning (gitleaks) in CI and a pre-commit hook.
- **AI, optional**: an AI chat (`/chat`) and an MCP tool endpoint
  (`/api/mcp`) for an AI orchestrator, both dormant until you set
  `AI_PROVIDER`. Every agent call is spend-capped and recorded. A personal-key
  MCP endpoint (`/api/mcp/builder`) lets developers work against the portal
  from Claude Code or Claude Desktop.

## Requirements

- Node.js 20.11+ and pnpm 9 (`corepack enable`)
- Docker Desktop (for the local MySQL database)
- Git
- For production: a Linux server with Node 20, MySQL 8.4 and PM2 (the deploy
  pipeline targets a Cloudways-style host over SSH + rsync, and is easy to
  adapt), a domain name, and an email provider (Gmail SMTP or Resend)

## Quick start (by hand)

Secure Server is a template. You make your own copy with the `new-client`
command, which renames everything to your organisation's name, picks local
ports and generates local-only secrets.

```bash
git clone https://github.com/nate-mckelvey/secure-server.git
cd secure-server

# 1. Describe your organisation: copy the config and edit the copy
#    (name, slug, npmScope, domain, users, pm2Prefix, mcpBearerEnvVar)
cp client.config.json ../acme.config.json

# 2. Create your portal (keep the destination path short on Windows)
node scripts/new-client/new-client.mjs --config ../acme.config.json --dest ../acme-portal

# 3. Start the database, create the tables and the starting data
cd ../acme-portal
pnpm db:up
pnpm db:migrate
pnpm db:seed

# 4. Give the first user a temporary password (printed once), then start
node scripts/ops/bootstrap-founder.mjs --email you@acme.com --local
pnpm dev                                       # http://localhost:3000/auth/signin
```

Sign in, set up two-factor authentication, and change the temporary password
at `/account/security`.

## Going live

[`NEW-CLIENT-PORTAL-SOP.md`](NEW-CLIENT-PORTAL-SOP.md) is the full checklist,
from server to go-live. The detailed guides are in [`docs/`](docs/):

- [`docs/deploy-runbook.md`](docs/deploy-runbook.md): server, GitHub secrets and the first deploy
- [`docs/dns-ssl-setup.md`](docs/dns-ssl-setup.md): domain and HTTPS
- [`docs/security-baseline.md`](docs/security-baseline.md): what is hardened and how
- [`docs/runbooks/`](docs/runbooks/): secret rotation and operations

`scripts/ops/gen-env-production.mjs` generates a production `.env` with fresh
secrets; keep it in your password manager, never in git.

## Project layout

```
apps/
  web/          Next.js app: sign-in, /admin, /account, /chat and API routes
  scheduler/    Cron host
  worker/       BullMQ background worker
packages/
  db/                   Drizzle schema, migrations, seeds, data access
  shared/               Logger, queues, crypto, AI provider, spend ceilings, config
  scheduler-jobs/       Cron handlers
  workflows/            Workflow packages (manifests, rules, test cases, release gate)
  ui/                   Shared UI components
  eslint-plugin-bobos/  Tenant-scope ESLint rules
scripts/
  new-client/   Make your own copy of the template
  ops/          Server preflight, production env, first-user bootstrap
  devjock/      Optional AI orchestrator setup
  verify/       Pre-PR, integration, migration and post-deploy checks
```

Start with [`docs/architecture.md`](docs/architecture.md) and
[`docs/tenant-isolation.md`](docs/tenant-isolation.md).

## Common commands

| Task                              | Command                                         |
| --------------------------------- | ----------------------------------------------- |
| Run the web app                   | `pnpm dev`                                      |
| All pre-PR checks                 | `pnpm verify:pre-pr`                            |
| Typecheck / lint / unit tests     | `pnpm typecheck`, `pnpm lint`, `npx vitest run` |
| Start / stop the local database   | `pnpm db:up` / `pnpm db:down`                   |
| Apply migrations / seed           | `pnpm db:migrate` / `pnpm db:seed`              |
| New migration from schema changes | `pnpm db:generate`                              |

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). AI assistants working in this repo
follow [`AGENTS.md`](AGENTS.md).

## Security

Please report vulnerabilities privately through GitHub's
"Report a vulnerability" (Security tab), not in a public issue.

## License

[MIT](LICENSE).
