# Deploy runbook — first production deploy

An ordered checklist for the first production deploy of the portal onto a
Linux server. It assumes you have already made your own copy of the repo
with the setup CLI ([NEW-CLIENT-PORTAL-SOP.md](../NEW-CLIENT-PORTAL-SOP.md)
Phase 1) and pointed DNS at the server ([dns-ssl-setup.md](dns-ssl-setup.md)).
Steps are tagged:

- **[PANEL]** — needs your hosting panel, password manager, or a human decision.
- **[SSH]** — runs on the server.
- **[LOCAL]** — runs from your machine or GitHub.

Placeholders: `<your-server-ip>`, `<ssh-user>`, `<app-root>` (the app's
folder, holding `public_html/` and `private_html/`), and your portal domain,
shown as `portal.example.com`.

If the server already hosts other apps, take a full backup first (snapshot
plus an off-server `mysqldump` and file archive) and don't change anything
until it is done.

---

## 1 · Provision the app [PANEL]

1. Create an app for the portal with its own MySQL database and system
   user. The deploy rsyncs code to `<app-root>/public_html/` and reads the
   runtime env from `<app-root>/private_html/.env.production`.
   - On a Cloudways-style managed server (example): **Add Application →
     Custom App**, then Application Settings → **WebStack: Hybrid (Apache)**
     so `.htaccess` (the reverse proxy to Node :3000) is honoured. The app
     folder is shown under Access Details, along with the database name,
     user and password.
2. Add your domain to the app and install a TLS certificate (Let's Encrypt
   is fine). If validation fails right after a DNS change, wait a few
   minutes and retry.
3. Make sure Apache has `mod_proxy_http` and `mod_headers` enabled.
   Without `mod_proxy_http`, the `.htaccess` proxy rule returns 500
   (AH01144). On managed hosts this may take a support request. On Nginx,
   write an equivalent `proxy_pass` to `127.0.0.1:3000`.

Port check: nothing else on the server may bind :3000.
`ss -tlnp | grep 3000` should be empty before the first PM2 start.

## 2 · Server runtime prep [SSH — one-time]

As the app's SSH user:

```bash
# Node 20.18.0 via nvm (system Node is often older)
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
# readlink: on hosts where $HOME is a symlink (e.g. to block storage), older
# nvm aborts on the unresolved path.
export NVM_DIR="$(readlink -f "$HOME")/.nvm"; . "$NVM_DIR/nvm.sh"
nvm install 20.18.0 && nvm alias default 20.18.0
corepack enable && corepack prepare pnpm@9.12.0 --activate
npm install -g pm2

# Bring PM2 back after a reboot (see runbooks/pm2-startup-on-reboot.md)
( crontab -l 2>/dev/null; echo '@reboot export NVM_DIR="$(readlink -f "$HOME")/.nvm"; . "$NVM_DIR/nvm.sh" && pm2 resurrect' ) | crontab -
```

## 3 · Runtime env [PANEL + SSH]

1. **[LOCAL]** Generate the file with fresh secrets, outside the repo:
   `node scripts/ops/gen-env-production.mjs --out <path-outside-repo>`.
2. Save the generated secrets in your password manager first.
3. Fill the `<FILL:...>` placeholders: the database URL from step 1, the
   Google OAuth client (redirect URI
   `https://portal.example.com/api/auth/callback/google`) — or delete the
   Google lines and use password sign-in — and any optional services you
   use (email, Redis, Sentry, Turnstile, DevJock). Leave `AI_PROVIDER`
   unset to keep AI off.
4. Place it on the server **outside the webroot**:

```bash
# on the server
install -m 600 /dev/null <app-root>/private_html/.env.production
cat > <app-root>/private_html/.env.production
# paste, Ctrl+D
```

5. Delete the local copy.

Keep the MCP bearer (`CLIENT_MCP_BEARER_TOKEN`) from this file in your
password manager; you need it again in step 7 if you turn AI on.

## 4 · GitHub repo + deploy pipeline [LOCAL + PANEL]

1. Create a **private** GitHub repo, add it as `origin`, and push `main`.
2. Generate a deploy key pair:
   `ssh-keygen -t ed25519 -f ~/.ssh/portal_deploy -N ""`.
   **[PANEL]** Add the public key to the SSH user (`~/.ssh/authorized_keys`,
   or your host's SSH-keys page).
3. Check the server: `scripts/ops/preflight-server.sh <ssh-user>@<your-server-ip> ~/.ssh/portal_deploy <app-root>/public_html`.
4. Set the repo secrets with
   `scripts/ops/set-deploy-secrets.sh <your-server-ip> <ssh-user> <app-root>/public_html ~/.ssh/portal_deploy`.
   It pipes each value over stdin (`gh secret set --body` from Git Bash on
   Windows silently rewrites `/home/...` paths) and sets:
   - `CLOUDWAYS_HOST` — the server IP or hostname
   - `CLOUDWAYS_USER` — the SSH user
   - `CLOUDWAYS_APP_PATH` — `<app-root>/public_html`
   - `CLOUDWAYS_SSH_KEY` — the **private** key file contents

   The names come from the example target; they work for any SSH server.
   Optional: `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT`,
   `NEXT_PUBLIC_SENTRY_DSN`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`.

5. Until `CLOUDWAYS_HOST` exists, `deploy-production.yml` exits green on
   every push to `main` (preflight gate), so it is safe to push before the
   server is ready.

## 5 · First deploy + smoke [LOCAL]

1. Actions → **Deploy Production → Run workflow** (or merge to `main` with
   CI green). The pipeline: build standalone → rsync → `pnpm install --prod`
   → drizzle migrate → seed → `pm2 startOrReload` → localhost smoke →
   gitSha verify.
2. Public smoke from a normal machine — expect `status: ok`,
   `checks.db: "ok"`, `gitSha` = the deployed SHA, and valid TLS:

```bash
curl -s https://portal.example.com/api/health
```

`pnpm verify:prod` and `pnpm verify:deploy` automate these checks — see
[verification.md](verification.md).

## 6 · First founder sign-in

Fresh seeds create the founders from `client.config.json` but give them no
password. If no Google OAuth client exists yet, nobody can sign in, so:

1. **[LOCAL]** `node scripts/ops/bootstrap-founder.mjs --email <founder-email>`
   generates a temporary password, prints it once, and prints an idempotent
   `user_credentials` upsert containing only the bcrypt hash.
2. **[SSH]** Run that SQL with `mysql` against the production database
   (credentials from `.env.production`).
3. Sign in at `https://portal.example.com/auth/signin`, enroll 2FA, and
   change the password at `/account/security` straight away.
4. Check `/admin` renders and `/admin/invoice-check` works.

## 7 · Orchestrator tools go-live (optional — only with AI on)

Do this after step 5 is green, and only if you are turning on the DevJock
orchestrator ([devjock-orchestrator.md](devjock-orchestrator.md)).

1. **[PANEL]** In the DevJock admin UI, on the portal's MCP server in your
   workspace, add the workspace-scoped **bearer credential** = the portal's
   `CLIENT_MCP_BEARER_TOKEN`. No API can do this; it is manual.
2. **[LOCAL]** `node scripts/devjock/sync-mcp-tools.mjs --attach` (with
   `DEVJOCK_BEARER_TOKEN`, `DEVJOCK_WORKSPACE_ID` and
   `DEVJOCK_ORCHESTRATOR_AGENT_ID` in the environment) registers the
   portal's tools and attaches them to the orchestrator agent.
3. Set `AI_PROVIDER=devjock` and the DevJock variables in
   `.env.production`, restart the PM2 processes, then verify a live tool
   call in `/chat` (for example ask the orchestrator to fetch a URL →
   `web_fetch` runs, and the call appears in `/admin/agent-invocations`).
   `scripts/smoke-mcp.mts` can also probe `/api/mcp` directly with the
   bearer.

## Known first-deploy gotchas

All are folded into the steps above:

- Apache without `mod_proxy_http` returns 500 (AH01144) on every request.
- `.htaccess` must **not** `set` `X-Forwarded-Host`: mod_proxy appends its
  own, and the comma-joined value breaks Auth.js.
- `gh secret set` from Git Bash rewrites POSIX paths; pipe values over stdin
  (`set-deploy-secrets.sh` does).
- The first founder sign-in needs a bootstrapped bcrypt `user_credentials`
  row when no Google OAuth client exists yet (step 6).

## 8 · Post-launch

- Work through the checklist at the end of
  [NEW-CLIENT-PORTAL-SOP.md](../NEW-CLIENT-PORTAL-SOP.md) (2FA enrollment,
  audit rows, scheduler crons, server backups).
- If you reused a server that hosts other apps, plan when they will be
  retired, then remove them and rotate every server, database, SSH and panel
  credential.
