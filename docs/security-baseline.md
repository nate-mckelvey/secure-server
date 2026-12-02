# Security baseline

The controls the portal relies on. Changes may add controls; removing one
needs a maintainer decision recorded in the PR.

## 1. Identity and sessions

- **Auth.js v5, JWT sessions.** Google OAuth; email and an admin-set
  password when `CREDENTIALS_LOGIN_ENABLED` is set. Passwords are bcrypt (cost 10)
  with a per-account lockout after 5 failures and a per-IP limit. An older
  pre-bcrypt hash format is refused, never compared.
- **Invite-only.** There is no self-sign-up; founders create users at
  `/admin/users`.
- **Second factor** for every account that enrols: TOTP (secret encrypted
  with `TOTP_ENCRYPTION_KEY`), email code, passkey (WebAuthn) or push, with
  recovery codes and optional 30-day trusted devices. Turning a factor off
  needs a confirmation link opened in the owner's verified session.
- **Session lifetime:** 30 days absolute from sign-in (`authTime`), whatever
  the activity. An admin can force a user to sign in again; older sessions
  are refused from then on.
- **One gate** (`apps/web/lib/auth-helpers.ts`) for every page, Server
  Action and route: session present, second factor done, user exists and is
  not soft-deleted, no newer force-reauth. A denied request gets a redirect
  or a 404, never a 403, so admin paths can't be discovered.
- **Roles and departments** (`apps/web/lib/access-model.ts`): founder /
  admin / builder see everything; members see only the workflows released to
  their department.

## 2. Machine access

| Caller   | Endpoint           | Auth                                                                                                                                 |
| -------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| DevJock  | `/api/mcp`         | shared bearer (`CLIENT_MCP_BEARER_TOKEN`), constant-time compare; 503 while AI is off                                                |
| Builders | `/api/mcp/builder` | personal key issued at `/admin/builder-keys` (hashed at rest, expiring, revocable); owner must still be an active founder or builder |

Both endpoints refuse oversized bodies while streaming, rate-limit per caller
and audit tool calls. Identity-scoped DevJock tools act for a user only
through a per-turn signed capability the portal mints, never an id the model
supplies.

## 3. Tenant isolation

Single company, but the app-layer tenant isolation stays on:
`@TenantScoped` annotations → `scoped-tables.json` (CI-checked) → the
`bobos/require-tenant-scope` lint rule. Admin queries that cross scope must
use `adminScopedQuery(reason, …)`. See [tenant-isolation.md](tenant-isolation.md).

## 4. Secrets

- Runtime secrets live in the server's env file
  (`<app-root>/private_html/.env.production`, mode 600, outside the
  webroot); CI/CD secrets in GitHub Actions. Nothing secret is committed: `.gitignore`, a Husky
  pre-commit scan and the CI Gitleaks job enforce it.
- Each secret has a rotation procedure, indexed in
  [runbooks/secret-rotation.md](runbooks/secret-rotation.md). Keep your own
  log of when each was last rotated.
- Integration credentials are encrypted at rest with
  `CLIENT_CONNECTIONS_ENCRYPTION_KEY` (a secondary key supports rotation) and
  decrypted only at call time.

## 5. Web and network

- CSP: the directives that cannot break a page (`frame-ancestors 'none'`,
  `base-uri`, `object-src`, `form-action`) are enforced; the full policy runs
  report-only until it is proven clean. Also HSTS (preload),
  `X-Frame-Options: DENY`, `nosniff`, a strict referrer policy and a locked-down
  permissions policy.
- Client IP for rate limits is the right-most non-loopback
  `X-Forwarded-For` hop, so it can't be spoofed through the proxy chain.
- Rate limits use Redis when it is configured and fall back to in-memory
  per-process counts otherwise; they never switch off.
- Account-security forms (2FA enrolment, turning a factor off, force
  sign-out everywhere) are protected by Cloudflare Turnstile.
- Agent web fetches are SSRF-guarded (private, loopback and metadata
  addresses refused, including IPv6 forms) and pinned to the resolved IP.
- SSH to the server is key-only.

## 6. Audit and monitoring

- `audit_log` records every admin mutation, export, key issuance and
  agent-ledger event, with the actor, target and a reason. PII in rows older
  than 30 days is redacted nightly.
- `security_events` records sign-in failures, lockouts, 2FA changes and
  rate-limit hits; high and critical events are emailed to
  `SECURITY_ALERT_TO_EMAIL`. Browse at `/admin/security-events`.
- Sentry for errors; `/api/health` for uptime; `/admin/production-health`
  for MySQL and Redis.

## 7. Data handling

- No payment data, government ids or banking details are stored.
- Server Actions never return raw errors to members: unexpected errors map
  to a fixed message (`apps/web/lib/action-errors.ts`).
- CSV exports are audited, capped at 10,000 rows, and neutralise
  spreadsheet formulas (`=`, `+`, `-`, `@` …).
- React escapes rendered content; any `dangerouslySetInnerHTML` needs a
  comment justifying its source.
- High-blast admin actions (clear a queue, force-disable 2FA, set a password,
  trigger a high-risk cron) require typing the target's name.
- GDPR erasure: soft-delete first, then an audited erasure job.

## 8. Operational checks for your install

Items outside the code that each install should check:

- Set `REDIS_URL`. Without it background jobs don't run and rate limits are
  per process ([runbooks/redis-url-provisioning.md](runbooks/redis-url-provisioning.md)).
- Configure an email provider and `SECURITY_ALERT_TO_EMAIL`, then confirm a
  high-severity security event actually arrives by email
  ([runbooks/resend-emailing.md](runbooks/resend-emailing.md)).
- If a caching proxy such as Varnish sits in front, exclude `/api/health`
  so monitors see the live answer.
- `client-web` listens on port 3000 on all interfaces. Firewall that port
  so only the reverse proxy can reach it, or bind it to localhost in
  `ecosystem.config.js`.
- Rotate secrets on a schedule and after anyone with access leaves
  ([runbooks/secret-rotation.md](runbooks/secret-rotation.md)).
