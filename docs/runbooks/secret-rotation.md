# Secret rotation runbook

> Related: [`docs/security-baseline.md`](../security-baseline.md) §4 (Secrets).

This runbook is the manual procedure for rotating any production secret used by the portal. Secrets with non-trivial behavior have their own dedicated playbook (linked from §3); this page holds the shared principles, the standard way to change `.env.production` on the server, and a summary of every secret.

**When to rotate:**

- **Scheduled**: on a regular cadence you choose (quarterly is a sensible default).
- **On suspicion**: any time a secret value appears in chat output, a screenshot, a log file, a commit, a chat message, or any other shared surface — even for an instant. "Probably wasn't seen" is not good enough; rotate.
- **On staff change**: any contributor with access to `private_html/.env.production`, the GitHub Actions secrets, or the hosting panel changes role or leaves.
- **On compromise**: see §6 below.

**Placeholders used throughout the runbooks:**

| Placeholder            | Meaning                                                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `<your-server-ip>`     | The production server's address (the `CLOUDWAYS_HOST` repo secret)                                                                                                 |
| `<ssh-user>`           | The SSH user the deploy runs as (the `CLOUDWAYS_USER` repo secret)                                                                                                 |
| `<app-path>`           | The app directory the deploy rsyncs into (the `CLOUDWAYS_APP_PATH` repo secret), e.g. `/home/master/applications/<app-id>/public_html` on a Cloudways-style server |
| `<env-file>`           | The runtime env file, `<app-path>/../private_html/.env.production` (a sibling of the app dir, outside the rsync target)                                            |
| `~/.ssh/portal_deploy` | The deploy SSH private key on the operator workstation                                                                                                             |
| `<owner>/<repo>`       | Your GitHub repository                                                                                                                                             |
| `portal.example.com`   | Your portal's public domain (`portal.domain` in `client.config.json`)                                                                                              |

---

## 1. Universal principles

These apply to every rotation regardless of secret type. The per-secret sections below assume them.

### 1.1 Never let a secret value reach a shared surface

| Prohibited                                                                                                                   | Use instead                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cat .env.production`, `cat -A .env.production` (anything that prints the file)                                              | `cut -d= -f1 .env.production` for keys; `wc -l` for line count; `md5sum` for whole-file diff; `awk -F= '{print $1, length($0)-length($1)-1}'` for value lengths |
| `echo $SECRET`, `echo "value: $SECRET"`                                                                                      | Source the env, then immediately use it in a curl/openssl command — never expand it into stdout                                                                 |
| Pasting the secret value into chat, even in code blocks                                                                      | Confirm by name + length only; if the value is genuinely needed, share it through your password manager, never chat                                             |
| Screenshotting a Cloudflare / Google Cloud / similar admin panel without scrolling reveal-on-click sections off-screen first | Crop or redact before saving the screenshot; assume an unredacted secret-revealing element will leak even with an "eye" icon over it                            |
| `Read-Host -AsSecureString` followed by pasting a multi-line script (clipboard remnants get consumed as the prompt response) | File-based push (§2). Never type / paste into an interactive prompt during a rotation                                                                           |

### 1.2 Defense-in-depth: assume the value will leak anyway

Even with discipline, leaks happen. Mitigations:

1. **Use a password manager as the canonical store** of every production secret, in a vault or folder dedicated to this portal. Rotating means updating the password manager too — not just the server.
2. **Keep a rotation log** outside the repo (password-manager notes, a private wiki): the date each secret was first set and every rotation since, with value lengths only — never values.
3. **gitleaks** runs as a pre-commit hook and in CI (`.github/workflows/gitleaks.yml`), blocking secret patterns from entering Git history.
4. **Host backups** may retain old `.env.production` content you cannot scrub, so a rotated secret can live on as "leaked-but-dead" in the backup chain. Treat that as the floor: rotating cuts off new use, it doesn't erase history.

### 1.3 Hard-reset PM2 after every env change — never `reload`

`ecosystem.config.js` reads `private_html/.env.production` itself when PM2 loads the file, and `pm2 reload … --update-env` run from the wrong working directory can **silently keep stale env**. Do not trust it for a secret change. The reliable pattern restarts every portal process from the app directory:

```bash
cd <app-path>
pm2 delete ecosystem.config.js && pm2 start ecosystem.config.js && pm2 save
```

`pm2 delete ecosystem.config.js` only removes the processes declared in that file (the `client-*` processes), so it is safe on a server that hosts other apps.

### 1.4 Verify post-rotation by **shape and behavior**, not value

After every rotation:

- File integrity: `md5sum` differs from before, `wc -l` matches expected, `cut -d= -f1` lists every expected key.
- Value lengths plausible (per the `awk` length probe — see the per-secret sections in §3 for expected lengths).
- Process picked up the new value: new PM2 PID compared against the pre-rotation PID; `tr '\0' '\n' < /proc/$PID/environ | cut -d= -f1` lists the expected key names.
- End-to-end: invoke whatever endpoint depends on the secret with a known-bad input and confirm the rejection path matches the **post-rotation** secret (e.g., Turnstile → fake token returns Cloudflare's `invalid-input-response`, not `invalid-input-secret`).

### 1.5 Dual-key transition pattern (when applicable)

Some secrets can be rotated without forcing every dependent operation to break at the cutover instant. These rotations follow a shared **dual-key transition pattern** with five steps:

1. **Generate** the new value via CSPRNG (`openssl rand -base64 32` for symmetric keys; `npx web-push generate-vapid-keys --json` for VAPID; etc.).
2. **Stage** the new value as a `_SECONDARY` env var alongside the current primary. Deploy + restart. The runtime now holds both but uses only the primary for new operations.
3. **Wait** for production traffic to confirm the secondary env reader is wired (no malformed-key throws, no boot errors).
4. **Promote** the new value to primary and demote the old to `_SECONDARY`. New operations use the new key; reads of legacy state fall back to the secondary when the primary fails.
5. **Drain** the legacy state (lazy re-encrypt per sign-in, bulk re-encrypt job, or user-side re-enrollment depending on secret type) for the duration of the transition window. After the window, **unset** the secondary.

The transition window length varies by secret:

| Secret type                                                 | Window  | Re-key path                                                              | Why this length                                                            |
| ----------------------------------------------------------- | ------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| Symmetric-encryption-at-rest (TOTP_ENCRYPTION_KEY)          | 30 days | Lazy re-encrypt per sign-in (passive)                                    | Covers monthly+ signers; bi-monthly drop to recovery codes                 |
| Asymmetric-identity (VAPID keypair)                         | 60 days | User-side explicit re-enrollment via UX banner (active)                  | Active path needs longer window; industry standard 60–90d                  |
| HMAC-signing (AUTH_SECRET for push/trust-device cookies)    | < 1h    | All cookies/JWTs invalidated at cutover; users re-issued on next request | Cookies are short-lived; HMAC verify can't fallback (no plaintext compare) |
| Single-cutover (SSH key, GitHub Actions secrets, REDIS_URL) | Instant | Atomic swap on the provider side; no transition path                     | The old value is gone immediately on the provider side                     |

The per-secret runbooks implement these five steps with the appropriate fallback at the decrypt/verify call site. See [`totp-encryption-key-rotation.md`](./totp-encryption-key-rotation.md) and [`vapid-private-key-rotation.md`](./vapid-private-key-rotation.md) for the canonical examples.

When the pattern doesn't apply (the bottom two rows above), the per-secret runbook documents the stop-the-world swap + recovery procedure.

**Provisioning vs rotation** — some env vars are _provisioned_ (first-time activation; absent → present) rather than rotated. The canonical example is [`redis-url-provisioning.md`](./redis-url-provisioning.md), which walks through enabling Redis, injecting the env var, and smoke-testing the consumers that stay dormant without it (BullMQ worker, rate limits, cron locks, the cleanup-tokens job). Provisioning doesn't fit the §1.5 dual-key pattern because there's no current value to overlap with — the safety net is each consumer's no-Redis path.

**Shared footguns:**

- **DUAL-KEY-TRANSITION-WINDOW FOOTGUN** — the secondary MUST stay readable for the full window. Dropping it early breaks reads for legacy state that hasn't been re-keyed yet. Hold + monitor coverage before dropping (the per-secret runbooks have the SQL for monitoring).
- **KEY-MATERIAL-LOGGING FOOTGUN** — NEVER log keys, encrypted blobs, partial fragments, or HMAC tags to Sentry / logger / audit_log / email tags. The discriminator (`usedKey: 'primary' | 'secondary'`) is safe in breadcrumbs; raw bytes never are.
- **SECONDARY-TYPO-SILENT-DISABLE FOOTGUN** — a malformed `_SECONDARY` value should hard-fail (`InvalidEncryptionKeyError` or equivalent) rather than fall back to a missing-secondary state. Rotation-time typos must surface immediately, not silently disable the fallback.
- **STALE-CACHE FOOTGUN** — module-level caches of decoded keys only clear on a process restart. The `pm2 reload` stale-env problem (§1.3) compounds it: stale env vars + stale cache means the secondary never gets read. Always restart with `pm2 delete && pm2 start && pm2 save`.

---

## 2. Standard push pattern (file-based)

Use this for every `.env.production` update on the server. Do NOT use interactive PowerShell `Read-Host` prompts — see the §1.1 footgun.

### 2.1 Compose locally

In an editor set to LF line endings, create a temp file with **only** the lines being changed:

```
KEY_1=<new value 1>
KEY_2=<new value 2>
```

Save it outside the repo, in a directory that is not synced to any cloud-backup tool (for example `~/portal-keys/keys.txt`).

### 2.2 Push via `scp -O`

The `-O` flag forces the legacy SCP protocol; the newer SFTP-mode default has a known regression on Windows OpenSSH that fails with "dest open: No such file or directory" against `/tmp` paths.

```bash
scp -O -i ~/.ssh/portal_deploy ~/portal-keys/keys.txt \
  <ssh-user>@<your-server-ip>:/tmp/portal-env-update.txt
```

### 2.3 Surgical replace on the server

The remote script below backs up the current env file, keeps every line whose key is NOT being changed, appends the new lines (CRLF stripped), atomically replaces the file, fixes permissions, and shreds the temp file. Set `ENV` to your `<env-file>` and `KEYS` to the keys being replaced.

```bash
ssh -i ~/.ssh/portal_deploy <ssh-user>@<your-server-ip> 'bash -s' <<'REMOTE'
set -euo pipefail
ENV=<env-file>
KEYS='KEY_1|KEY_2'                                 # keys being replaced
TS=$(date +%s)
BAK=${ENV}.bak.${TS}
md5sum "$ENV"                                      # md5-before
cp "$ENV" "$BAK"; chmod 600 "$BAK"
grep -vE "^(${KEYS})=" "$ENV" > /tmp/env.new || true   # keep untouched lines
chmod 600 /tmp/env.new
tr -d '\r' < /tmp/portal-env-update.txt >> /tmp/env.new # append CRLF-stripped
[ -n "$(tail -c1 /tmp/env.new)" ] && echo "" >> /tmp/env.new   # ensure trailing LF
mv /tmp/env.new "$ENV"
chmod 600 "$ENV"
shred -u /tmp/portal-env-update.txt
md5sum "$ENV"                                      # md5-after (must differ)
wc -l "$ENV"
grep -nE '^[A-Z_]+=' "$ENV" | sed 's/=.*/=<REDACTED>/'
awk -F= 'NF>=2 {val=$0; sub(/^[^=]*=/,"",val); print NR": "$1" len="length(val)}' "$ENV"
ls -la "$ENV"
REMOTE
```

Check the `ls -la` output: the file should still be owned by the user PM2 runs as, with mode `600`.

### 2.4 Hard-reset PM2 (per §1.3)

```bash
ssh -i ~/.ssh/portal_deploy <ssh-user>@<your-server-ip> 'bash -s' <<'REMOTE'
set -euo pipefail
export NVM_DIR=$HOME/.nvm; source $NVM_DIR/nvm.sh
cd <app-path>
OLDPID=$(pm2 pid client-web)
echo "old pid: $OLDPID"
pm2 delete ecosystem.config.js
pm2 start ecosystem.config.js
pm2 save
sleep 2
NEWPID=$(pm2 pid client-web)
echo "new pid: $NEWPID"
[ "$OLDPID" != "$NEWPID" ] || { echo "PID UNCHANGED — restart did not happen"; exit 1; }
# List the key names the new process sees (adjust the pattern to the keys you changed):
tr '\0' '\n' < /proc/$NEWPID/environ | cut -d= -f1 | sort | grep -E '^(AUTH_|TURNSTILE_|NEXT_PUBLIC_TURNSTILE_)'
REMOTE
```

The deploy workflow runs Node through nvm, so the nvm line is needed for `pm2` to be on `PATH` in a non-interactive SSH session.

### 2.5 Local cleanup

Delete the local temp file as soon as the push succeeds.

```bash
# Linux / macOS
shred -u ~/portal-keys/keys.txt
```

```powershell
# Windows — best-effort overwrite, then delete
$f = "$HOME\portal-keys\keys.txt"
$bytes = (Get-Item $f).Length
[byte[]]$zeros = ,0 * $bytes
[IO.File]::WriteAllBytes($f, $zeros)
Remove-Item -Path $f -Force
```

### 2.6 Shred old backup once smoke tests pass

```bash
ssh -i ~/.ssh/portal_deploy <ssh-user>@<your-server-ip> \
  'shred -uvz -n3 <env-file>.bak.*'
```

Do this **only after** the post-rotation smoke tests confirm the new secret works. If they fail, the backup is your way back.

---

## 3. Per-secret rotation procedures

### 3.1 `AUTH_SECRET` (Auth.js v5)

> **Dedicated playbook:** [`auth-secret-rotation.md`](./auth-secret-rotation.md). Use the playbook for the actual rotation. It explains why there is no dual-key option and why rotating invalidates all cookie-signed state at once (sessions + push 2FA challenges + trusted-device cookies), plus the advance-announcement step.

**Source:** generate locally — `openssl rand -base64 32` (or `npx auth secret`).

**Shape:** 44 chars (32 bytes base64-encoded).

**⚠ Side effect:** rotating `AUTH_SECRET` invalidates THREE cookie-signed surfaces simultaneously — Auth.js JWT session cookies, push 2FA challenge cookies, and trusted-device cookies. Give users advance notice and rotate in a low-traffic window.

**Smoke test:** open an incognito window → `https://portal.example.com/login` → sign in → confirm landing on `/` with a fresh session cookie. PLUS a push 2FA challenge round-trip (if push is enrolled). PLUS trusted-device cookie re-mint (a previously-trusted browser should be forced through 2FA again).

### 3.2 `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET`

> **Dedicated playbook (secret):** [`google-oauth-client-secret-rotation.md`](./google-oauth-client-secret-rotation.md). It covers Google's dual-secret overlap window (up to 2 active client secrets — the safety net) and why the client ID cannot be rotated in place (a new client ID is an OAuth client migration, not a value swap).

**Source:** Google Cloud Console → APIs & Services → Credentials → the portal's OAuth client. The client ID is fixed once created; the **secret** is the only rotatable piece. To rotate, create a **new** client secret on the same client (max 2 at a time), deploy, then revoke the old one.

**Shape:** `AUTH_GOOGLE_ID` ~72 chars (`<num>-<hash>.apps.googleusercontent.com`), `AUTH_GOOGLE_SECRET` 35 chars (`GOCSPX-` + 28 chars).

**⚠ Side effect:** zero user-facing impact at cutover (Google's dual-secret overlap means in-flight OAuth flows succeed against either secret). Hold a 24h+ overlap before revoking the old secret.

**Smoke test:** same incognito Google sign-in flow as §3.1.

### 3.3 `NEXT_PUBLIC_TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY`

> **Dedicated playbook (secret key):** [`turnstile-secret-key-rotation.md`](./turnstile-secret-key-rotation.md). It covers the no-overlap cadence (Cloudflare invalidates the old secret the instant the new one is generated — move fast) and why the site key is public-by-design ("rotating" it is a different operation).

**Source:** Cloudflare Dashboard → Turnstile → the portal's widget → Settings → **Rotate secret key**. (The site key only changes if you create a new widget. It is baked into the client bundle at build time from the `NEXT_PUBLIC_TURNSTILE_SITE_KEY` repo secret.)

**Shape:** site key 24 chars, secret key 35 chars (both typically start `0x4AAAAAAA…`).

**Smoke test:**

```bash
ssh -i ~/.ssh/portal_deploy <ssh-user>@<your-server-ip> 'bash -c "set -a; source <env-file>; set +a; \
  curl -sS -X POST https://challenges.cloudflare.com/turnstile/v0/siteverify \
    --data-urlencode secret=\$TURNSTILE_SECRET_KEY \
    --data-urlencode response=fake-token-format-check"'
```

Expected: `{"error-codes":["invalid-input-response"], ...}` — proves Cloudflare accepted the secret. **`invalid-input-secret`** in the response = the secret is malformed or not the rotated value.

Then hit the wrapper:

```bash
curl -sS -X POST https://portal.example.com/api/turnstile/verify \
  -H 'Content-Type: application/json' -d '{"token":"fake"}' -w "\nHTTP %{http_code}\n"
```

Expected: `HTTP 400 {"success":false,"errorCodes":["invalid-input-response"]}`.

### 3.4 `TOTP_ENCRYPTION_KEY` (dual-key transition)

> **Dedicated playbook:** [`totp-encryption-key-rotation.md`](./totp-encryption-key-rotation.md). It implements the §1.5 dual-key transition pattern with a 30-day window and a lazy re-encrypt path.

**Source:** generate locally — `openssl rand -base64 32`.

**Shape:** 44 chars (32 bytes base64-encoded).

**⚠ Side effect:** rotating `TOTP_ENCRYPTION_KEY` without the dual-key transition (a stop-the-world swap) locks every TOTP-enrolled user out of TOTP sign-in until they recover with recovery codes and re-enroll. Always use the dual-key transition for scheduled rotations.

**Companion env var (rotation window only):** `TOTP_ENCRYPTION_KEY_SECONDARY` — set to the previous key during the 30-day transition; unset in steady state. It is loaded in `apps/web/lib/totp-encryption-key.ts`; the decrypt sites try the primary first and fall back to the secondary on an auth-tag mismatch (`packages/shared/src/encryption.ts`).

**Smoke test:** a test user signs in with their TOTP code after the playbook's promote step. Unit coverage lives in `packages/shared/src/encryption.test.ts`.

### 3.5 `VAPID_PRIVATE_KEY` + `VAPID_PUBLIC_KEY` (re-enrollment transition)

> **Dedicated playbook:** [`vapid-private-key-rotation.md`](./vapid-private-key-rotation.md). It implements a 60-day re-enrollment window driven by a user-side banner; the §1.5 dual-key pattern does NOT apply (the playbook explains why).

**Source:** generate locally — `npx web-push generate-vapid-keys --json`.

**Shape:** public key ~88 chars (uncompressed P-256, base64url-encoded); private key 43–44 chars (32-byte ECDSA scalar, base64url-encoded).

**⚠ Side effect:** **VAPID-ROTATION-INVALIDATES-SUBSCRIPTIONS FOOTGUN** — every existing `user_2fa_push_subscriptions` row becomes dead at the moment of cutover. Users must re-enroll explicitly (the public key is captured into each provider-side endpoint at subscribe time and can't be re-keyed retroactively). Plan for a user-facing re-enrollment window with the banner.

**Pre-rotation gate:** users whose ONLY 2FA factor is push will be locked out of sign-in during the window. The playbook has the query that finds them; email them before rotation to set up TOTP / WebAuthn first.

**Smoke test:** per the playbook — enroll push on a clean browser after cutover, trigger a sign-in challenge, complete the match-number tap.

### 3.6 Deploy SSH key (`CLOUDWAYS_SSH_KEY`)

> **Dedicated playbook:** [`ssh-key-rotation.md`](./ssh-key-rotation.md). It covers the dual-write coordination (server `authorized_keys` + the `CLOUDWAYS_SSH_KEY` repo secret + a retained local copy of the old key for rollback), why `authorized_keys` must be appended to and never overwritten, and why setting a repo secret does not trigger a deploy (verify with a no-op commit).

**Source:** generate a new keypair — `ssh-keygen -t ed25519 -f ~/.ssh/portal_deploy_new -N "" -C "portal-deploy-rotated-$(date +%Y%m%d)"`.

**Push:** see [`ssh-key-rotation.md`](./ssh-key-rotation.md) §3 — 6 steps (generate → append to authorized_keys → set the repo secret → no-op-commit deploy verification → remove the old pubkey → promote the local key file).

**Smoke test:** any read-only SSH command (`ssh -i ~/.ssh/portal_deploy <ssh-user>@<your-server-ip> 'whoami && date'`).

### 3.7 GitHub Actions secrets

> **Dedicated meta-playbook:** [`gh-actions-secrets-rotation.md`](./gh-actions-secrets-rotation.md). It covers the shared pattern for every repo secret except `CLOUDWAYS_SSH_KEY` (see §3.6): there is no overlap window, existing values cannot be read back (your password manager must be the source of truth), and you verify with a no-op commit.

**Source:** repo → Settings → Secrets and variables → Actions.

**Process:** GitHub doesn't expose existing secret values; rotation is "set the new value" via the UI or `gh secret set NAME` with the value on stdin. The old value is gone immediately; no overlap window. Trigger the consuming workflow to verify.

### 3.8 `RESEND_API_KEY` (provider-atomic rotation)

> **Dedicated playbook:** [`resend-api-key-rotation.md`](./resend-api-key-rotation.md). It explains why there is no dual-key option and why, on compromise, you must audit Resend's own send log — not just the portal's data.

Only relevant when `EMAIL_PROVIDER=resend`.

**Source:** Resend dashboard → API keys → **Create API Key**. The new value displays once; copy it to the local temp file (§2.1).

**Shape:** `re_` prefix + ~33 chars = ~36 chars total.

**Roll specifics:** the old key stays valid until you explicitly revoke it. Follow "create new, smoke-test, then revoke old" to avoid revoking prematurely. The compromise path skips the overlap and revokes the old key immediately.

**⚠ Side effect:** zero user-facing impact at cutover. Transactional email resumes with the new key after the PM2 restart.

**Smoke test:** send a real transactional email through the portal (for example the 2FA disable-confirm flow). Full procedure in the playbook.

### 3.9 `GMAIL_SMTP_APP_PASSWORD`

Only relevant when `EMAIL_PROVIDER=gmail`.

**Source:** the Google account named in `GMAIL_SMTP_USER` → Security → App passwords → create a new app password. Google shows it once.

**Process:** push the new value with §2, restart per §2.4, send a test email (as in §3.8), then revoke the old app password on the same Google account screen. Revoking takes effect immediately, so do it only after the test email arrives.

### 3.10 `REDIS_URL`

> **Dedicated playbook:** [`redis-url-rotation.md`](./redis-url-rotation.md). It explains why there is no dual-instance option, Case A (password reset on the same instance; state preserved) vs Case B (move to a new instance; in-flight jobs must be drained), and why all three PM2 processes must restart together. First-time activation is documented separately in [`redis-url-provisioning.md`](./redis-url-provisioning.md).

**Source:** your Redis host's password reset (Case A), or a new Redis instance per `redis-url-provisioning.md` (Case B).

**Shape:** `redis://<user>:<password>@<host>:<port>/<db>`. The URL contains the password verbatim — **treat the whole URL as a secret**.

**⚠ Side effect:** Case A — a brief NOAUTH window between the password reset and the PM2 restart; the Redis client reconnects with the new password from env. Case B — in-flight BullMQ jobs on the old instance are stranded unless drained first.

**Companion env var:** `REDIS_KEY_PREFIX` — normally unchanged by a rotation; see the playbook if you move instances.

**Smoke test:** the checks in [`redis-url-rotation.md`](./redis-url-rotation.md) — rate-limit enforcement, worker job pickup, a cron tick and its audit_log row.

### 3.11 `CLIENT_CONNECTIONS_ENCRYPTION_KEY` (integration-credential vault)

> **Dedicated playbook:** [`client-connections-encryption-key-rotation.md`](./client-connections-encryption-key-rotation.md). It covers the deploy-before-key ordering, the re-encrypt script (`packages/db/reencrypt-client-connections.ts`: dry-run → backup → apply → read-back verify), the `encryption_key_id` values, and rollback from the backup.

**Source:** `openssl rand -base64 32`.

**Shape:** 44 chars (32-byte base64).

**Roll specifics:** `CLIENT_CONNECTIONS_ENCRYPTION_KEY` is the only key that decrypts the vault. A rotation is a §1.5-style dual-key transition using the optional `CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY` slot: set the new key as primary and the old key as secondary, re-encrypt every row in one supervised pass, then drop the secondary. Because the vault holds few rows, a single re-encrypt pass replaces a long drain window.

**⚠ Side effect:** losing this key means every stored integration credential must be re-entered. Keep it in your password manager.

**Smoke test:** after the re-encrypt, every row reports the new key id, and a credential saved on `/admin/connections` reads back through the normal code path (see the playbook).

### 3.12 `CLIENT_MCP_BEARER_TOKEN` (agent-tools endpoint)

The bearer the AI agent harness presents to `/api/mcp`. Only relevant when AI is on (`AI_PROVIDER=devjock`). The setup CLI renames this variable; its current name is `mcpBearerEnvVar` in `client.config.json`.

**Source:** any 64+ character random string, e.g. `node -e "console.log(require('crypto').randomBytes(48).toString('base64url').slice(0,64))"`.

**Process:** there is no overlap — the endpoint accepts exactly one bearer. Push the new value with §2 and restart per §2.4, then immediately update the bearer credential for the portal's MCP server in the DevJock admin UI (workspace-scoped credential; there is no API for this step). Agent tool calls fail between the two steps, so do them back to back.

**Smoke test:** a request to `https://portal.example.com/api/mcp` with a wrong bearer returns `401`, and an orchestrator chat that uses a portal tool succeeds.

### 3.13 DevJock credentials (`DEVJOCK_BEARER_TOKEN`, `DEVJOCK_REFRESH_TOKEN`, `DEVJOCK_CLIENT_ID`)

Only relevant when AI is on. These are your own DevJock login credentials, not values the portal generates. The bearer is short-lived; when `DEVJOCK_REFRESH_TOKEN` + `DEVJOCK_CLIENT_ID` are set, the portal refreshes it on a 401 (`packages/shared/src/devjock.ts`). To rotate, sign in to DevJock again, push the new values with §2, and restart per §2.4. If you also store `DEVJOCK_BEARER_TOKEN` as a repo secret (used by the deploy workflow's optional MCP tool-sync step), update it per §3.7.

### 3.14 Other values

| Variable                                | Notes                                                                                                                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                          | Change the MySQL user's password at your database host, push the new URL with §2, restart per §2.4, check `/api/health`.                                                       |
| `SENTRY_DSN` / `NEXT_PUBLIC_SENTRY_DSN` | Public-by-design. Roll the DSN in Sentry (Project → Client Keys). `NEXT_PUBLIC_SENTRY_DSN` is baked in at build time from the repo secret, so update it per §3.7 and redeploy. |
| `SENTRY_AUTH_TOKEN`                     | Repo secret used for release tagging — §3.7.                                                                                                                                   |

---

## 4. Footgun reference

Quick-glance summary of the general footguns.

| Footgun                                                      | Symptom                                                                                    | Fix                                                                                                             |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `cat -A .env.production` for diagnostics                     | Echoes secret values to chat / log / screenshot                                            | Use `cut -d= -f1` for keys, `awk` length probe for shape, `md5sum` for whole-file diff                          |
| `Read-Host -AsSecureString` followed by paste                | The prompt swallows the **next pasted line** as the response, not the value you intended   | Always use file-based push (§2)                                                                                 |
| `pm2 reload ecosystem.config.js --update-env` from wrong cwd | Running process keeps stale env; smoke tests pass against the env file but fail in-process | Always `pm2 delete && pm2 start && pm2 save`, never `reload`                                                    |
| `scp` from Windows OpenSSH default mode                      | `scp: dest open "/tmp/x": No such file or directory` (false negative)                      | `scp -O` to force the legacy protocol                                                                           |
| `gh secret set NAME --body "$v"` from Git Bash               | Path-like values (`/home/...`) are silently rewritten to Windows paths by MSYS             | Pipe the value on stdin: `printf '%s' "$v" \| gh secret set NAME` (as `scripts/ops/set-deploy-secrets.sh` does) |
| Screenshotting a provider admin panel                        | Reveal-on-click sections leak secrets even with eye-icon redaction                         | Scroll the section off-screen before capture, or crop                                                           |

---

## 5. After every rotation

1. Add an entry to your rotation log (§1.2): date (UTC), secret name, reason (scheduled / on-suspicion / staff-change / compromise), who performed it, value-shape change (lengths only), smoke-test outcome.
2. Update the password manager with the new value.
3. If the rotation was on-suspicion or compromise, also write an incident note in your incident tracker.
4. Shred any local temp files (§2.5) and server-side backup files (§2.6).
5. Set a reminder for the next scheduled rotation.

---

## 6. Compromise response

If a secret is **definitively** compromised (committed to a public repo, leaked to a third party, found in attacker-accessible logs):

1. Rotate the affected secret **immediately** per §3 — do not wait for a maintenance window.
2. If the secret could grant external access (provider API keys, OAuth secrets), check the upstream provider's audit log for unauthorized usage in the leak window.
3. Write an incident note: leak surface, timeline, blast radius, mitigations applied, follow-ups.
4. If user data may have been accessed, follow your own incident-response and notification obligations.
