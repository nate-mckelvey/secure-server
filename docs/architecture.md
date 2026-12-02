# Secure Server — Architecture

Secure Server is a self-hosted business portal: a single-company operations
portal where staff run day-to-day workflows, and where AI agents can be
switched on later. This page is the map; each section links to the document
with the detail. Examples use `portal.example.com` for the portal's hostname.

## Runtime

One Linux server runs three PM2 processes from this repo (see
`ecosystem.config.js`). They share one MySQL 8 database and one filesystem.

```
Browser ─▶ reverse proxy (Apache or Nginx; Varnish on some managed hosts) ─▶ client-web  :3000  (Next.js 16, standalone)
                                                            │
                                    MySQL ◀──────────────────┼──────────────▶ Redis (BullMQ) — optional
                                      ▲                      │                     ▲
                                      │                      ▼                     │
                               client-scheduler      client-worker ──────────────┘
                               (node-cron, 1 instance) (BullMQ consumers; dormant without REDIS_URL)

External: Google OAuth · Resend (email) · DevJock (AI agents, off by default) · Sentry (optional)
```

| PM2 process        | Code             | Role                                                        | Instances     |
| ------------------ | ---------------- | ----------------------------------------------------------- | ------------- |
| `client-web`       | `apps/web`       | UI, Server Actions, API routes, auth, both MCP endpoints    | 1             |
| `client-scheduler` | `apps/scheduler` | Cron host; runs the jobs in `packages/scheduler-jobs`       | **exactly 1** |
| `client-worker`    | `apps/worker`    | BullMQ consumers for the background queues; idles w/o Redis | 1             |

The PM2 names are placeholders that the setup CLI renames for your install
(see [NEW-CLIENT-PORTAL-SOP.md](../NEW-CLIENT-PORTAL-SOP.md)). The scheduler
must never run twice (crons would double-fire). If a caching proxy such as
Varnish sits in front, it may cache some GET responses — check deploys with
`/api/health?cb=<timestamp>`.

## Repository

```
apps/
├── web/          Next.js app router: /admin, /account, /chat, /usage, /api/*
├── scheduler/    node-cron host (schedule in packages/shared/src/scheduled-cron-jobs.ts)
└── worker/       BullMQ worker (GDPR erasure, token cleanup)
packages/
├── db/                   Drizzle schema, migrations, data-access modules, scoped-tables.json
├── shared/               cross-app code: logger, queues, AI provider, spend ceilings, crypto, client config
├── scheduler-jobs/       cron handlers (health rollup, token cleanup, audit-log redaction, config drift)
├── workflows/            workflow packages: manifests, frozen test cases, release gate
├── ui/                   design-system primitives
└── eslint-plugin-bobos/  tenant-scope lint rules
client.config.json        per-install settings (identity, spend ceilings, chat access, pinned DevJock agents)
```

## Who can do what

Sign-in is invite-only, using Auth.js v5 with JWT sessions: Google OAuth,
plus email and an admin-set password when `CREDENTIALS_LOGIN_ENABLED` is set
(bcrypt only). Second factor: TOTP, email code, security key (WebAuthn) or
web push, with recovery codes and optional trusted devices. Sessions have a
30-day absolute lifetime, and an admin can force any user to sign in again.

Every page, Server Action and route handler goes through one gate in
`apps/web/lib/auth-helpers.ts`, which checks the session, the second factor,
that the user still exists and is not soft-deleted, and any force-reauth.

Access is decided in `apps/web/lib/access-model.ts`:

| Role                      | Sees                                                                          |
| ------------------------- | ----------------------------------------------------------------------------- |
| `founder`                 | everything, including user management, audit log and security events          |
| `admin`, `builder`        | every workflow and the data streams (connections, queues, health, crons)      |
| `operator`, `client_user` | only the workflows tagged with their department (`user_types`), once released |

Workflows are packaged in `packages/workflows` with frozen test cases, a
release gate and two-person approval. The repo ships one example,
`invoice-check` (`/admin/invoice-check`, department `accounting`) — see
[workflow-packages.md](workflow-packages.md) and
[approvals-held-state.md](approvals-held-state.md).

## Background work

- **Crons** (`client-scheduler`): daily health and AI-cost digest, token
  cleanup, audit-log redaction (30-day PII window) and a weekly config-drift
  check. Founders, admins and builders can trigger them at
  `/admin/scheduler-crons`; builders pause or reschedule them over the
  builder MCP, and the page shows any override.
- **Queues** (`client-worker`): `gdpr-erasure` and `cleanup-tokens`. Each has
  a dead-letter handler that writes an audit row. `/admin/queues` shows live
  state and dead-letter history.
- **Without `REDIS_URL`** the worker idles, and the rate limiters count in
  memory per process instead of in Redis. See
  [runbooks/redis-url-provisioning.md](runbooks/redis-url-provisioning.md).

See [orchestration-patterns.md](orchestration-patterns.md) for when work runs
as a cron, a queue job or inline.

## AI (off by default)

AI is a portal-wide switch: `AI_PROVIDER` unset means `none`. While it is off:

- `/api/mcp` (DevJock's callback into the portal) answers 503 before reading
  anything;
- `/chat` and the AI admin pages (chat sessions, agent invocations) are hidden;
- every agent call returns "dormant" and writes nothing.

When it is on, every agent call goes through `ledgeredAgentCall()`
(`packages/shared/src/ledgered-agent-call.ts`). It applies the agent's spend
ceiling (`client.config.json` → `spendCeilings`, else the agent's own code
default, else $1.00), withholds a reply that costs more than the hard cap, and
writes exactly one `agent_invocations` row per call. See
[devjock-orchestrator.md](devjock-orchestrator.md).

Builders work on the portal from Claude Code or Claude Desktop through the
**builder MCP** (`/api/mcp/builder`). It uses personal keys issued at
`/admin/builder-keys`, and every tool call is audited under the person — see
[builder-mcp.md](builder-mcp.md). Both MCP endpoints share one JSON-RPC
transport (`apps/web/lib/mcp/jsonrpc.ts`).

## Data and tenant isolation

Secure Server is a single-company portal, but the schema keeps a tenant
model. Every table is annotated (`@TenantScoped`), the annotations generate
`packages/db/scoped-tables.json`, and the `bobos/require-tenant-scope` lint
rule fails any query on a scoped table without its tenant filter or an
explicit `adminScopedQuery(reason, …)`. CI checks that the JSON is in sync —
see [tenant-isolation.md](tenant-isolation.md).

## Security controls at a glance

- Audit log for every admin mutation and export (`audit_log`, PII redacted
  after 30 days), and a security-event ledger with email alerts for high and
  critical events (`/admin/security-events`).
- Per-IP and per-user rate limits on sign-in, 2FA, password reset and both
  MCP endpoints.
- CSP: a safe subset enforced, the full policy in report-only mode; HSTS and
  `X-Frame-Options: DENY`.
- Outbound fetches from agent tools are SSRF-guarded and pinned to the
  resolved IP.
- CSV exports are audited, capped at 10,000 rows, and neutralise
  spreadsheet formulas.
- Integration credentials are encrypted at rest (`/admin/connections`).

Details: [security-baseline.md](security-baseline.md).

## Deployment

`main` is production. A merge to `main` runs CI (lint, typecheck, unit and
integration tests, standalone-build smoke, scoped-tables sync, Gitleaks).
When CI passes, **Deploy Production** builds, rsyncs to the server, runs
migrations, reloads the PM2 processes, and smoke-tests `/api/health`. The
deploy is a no-op until its repository secrets are set. A staging workflow
exists as a stub only. See [deploy-runbook.md](deploy-runbook.md) and
[dev-workflow.md](dev-workflow.md).
