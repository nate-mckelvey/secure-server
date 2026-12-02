# GitHub Actions secrets rotation — atomic-cutover meta-playbook

> Companion: [`secret-rotation.md`](./secret-rotation.md) (parent runbook; §1.5 covers the dual-key transition pattern). **This playbook is the shared pattern for any GitHub Actions repo secret** — a secret that also has a dedicated playbook should use that one.
> Source of truth: the repo's Settings → Secrets and variables → Actions page, and every workflow under `.github/workflows/*.yml` that reads `${{ secrets.* }}`.

This runbook is the procedure for rotating any GitHub Actions repository secret. Unlike app-side env vars (which have a `.env.production.bak` rollback) or provider-managed secrets (which often support an overlap), GitHub Actions secrets are **single-value and atomic**: setting a new value immediately replaces the old one, there is no overlap window, and you cannot read existing values back.

**Secrets the workflows read today:**

| Secret                           | Used by                                                     | Dedicated playbook                                                               |
| -------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `CLOUDWAYS_SSH_KEY`              | `Deploy Production` (SSH key setup, rsync, remote commands) | [`ssh-key-rotation.md`](./ssh-key-rotation.md) — use that one                    |
| `CLOUDWAYS_HOST`                 | `Deploy Production` (target server; also arms the workflow) | this playbook                                                                    |
| `CLOUDWAYS_USER`                 | `Deploy Production` (SSH user)                              | this playbook                                                                    |
| `CLOUDWAYS_APP_PATH`             | `Deploy Production` (rsync target)                          | this playbook                                                                    |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | `Deploy Production` (baked into the client build)           | see [`turnstile-secret-key-rotation.md`](./turnstile-secret-key-rotation.md) too |
| `NEXT_PUBLIC_SENTRY_DSN`         | `Deploy Production` (baked into the client build)           | this playbook                                                                    |
| `SENTRY_AUTH_TOKEN`              | `Deploy Production` (release tagging; optional)             | this playbook                                                                    |
| `SENTRY_ORG` / `SENTRY_PROJECT`  | `Deploy Production` (release tagging; optional)             | this playbook                                                                    |
| `DEVJOCK_BEARER_TOKEN`           | `Deploy Production` (optional MCP tool sync; AI installs)   | this playbook                                                                    |

`GITHUB_TOKEN` is issued automatically per run and never needs rotating. Organization-owned repos may also set `GITLEAKS_LICENSE` for the gitleaks workflow (see the header of `.github/workflows/gitleaks.yml`).

The `CLOUDWAYS_*` names come from the example deploy target (a Cloudways-style managed server); they hold ordinary SSH coordinates and work for any Linux host. `scripts/ops/set-deploy-secrets.sh` sets the four deploy secrets in one go.

If any secret is **definitively** compromised, rotate immediately per §6. The blast radius depends on the secret — see §6.

---

## 1. Why this is different from app-side / provider-managed secrets

The §1.5 dual-key transition pattern in [`secret-rotation.md`](./secret-rotation.md#15-dual-key-transition-pattern-when-applicable) does NOT apply to GitHub Actions secrets:

```
GitHub Actions secrets are encrypted at rest and decrypted into the
runner's env at job start. Each secret is a SINGLE value per name — there
is no "primary / secondary" support.

Setting a new value ATOMICALLY replaces the old. The old value is gone from
GitHub instantly; no archive, no overlap. To roll back you must re-set the
old value — which is only possible if you still have it in your password
manager.

GitHub does NOT let you read existing secret values via API or UI. You can
confirm a secret exists, but not fetch it. So your PASSWORD MANAGER is the
source of truth for what each secret should be.

GH-SECRETS-NOT-READABLE-POST-SET FOOTGUN: never assume you can recover a
value from GitHub. Confirm the password manager has the current value
BEFORE rotating.
```

GitHub Actions secrets are therefore **single-cutover atomic** rotations. The compromise path and the scheduled path differ only in urgency.

---

## 2. Pre-flight

1. **Confirm the rotation reason.** Scheduled, on-suspicion (the value reached a shared surface), staff-change (a contributor with secret access left), or compromise (definitive leak — see §6).
2. **Identify the secret.** `gh secret list --repo <owner>/<repo>` shows names and updated-at timestamps, not values.
3. **Check for a dedicated playbook** (table above). `CLOUDWAYS_SSH_KEY` → [`ssh-key-rotation.md`](./ssh-key-rotation.md).
4. **Confirm the password manager has the current value.** If it doesn't, you can't roll back safely. Fix that first — usually by re-deriving the value from its upstream source (hosting panel, Sentry settings).
5. **Confirm `gh` CLI auth.** `gh auth status`; you need admin rights on the repo to manage secrets (or use the web UI).
6. **Find the workflows that consume the secret:**
   ```bash
   grep -rln "secrets\.SECRET_NAME" .github/workflows/
   ```
   You'll trigger one of them to verify the new value (§3 Step 3).

---

## 3. Rotation (3 steps)

### Step 1 — Generate the new value

Source varies by secret:

| Secret                           | Source                                                                                    | Shape                            |
| -------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------- |
| `CLOUDWAYS_HOST`                 | Your host's server details (e.g. a Cloudways-style panel → Server → Master Credentials)   | IPv4 address or hostname         |
| `CLOUDWAYS_USER`                 | Same screen (SSH username)                                                                | username string                  |
| `CLOUDWAYS_APP_PATH`             | The app's directory on the server (e.g. `/home/master/applications/<app-id>/public_html`) | absolute path                    |
| `SENTRY_AUTH_TOKEN`              | Sentry → Settings → Auth Tokens → Create New                                              | `sntrys_…`                       |
| `SENTRY_ORG` / `SENTRY_PROJECT`  | Sentry org / project slug (changes only on a rename)                                      | slug string                      |
| `NEXT_PUBLIC_SENTRY_DSN`         | Sentry → Project → Settings → Client Keys → generate a new key                            | `https://<key>@<host>/<project>` |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | Cloudflare → Turnstile → widget (changes only if you create a new widget)                 | 24 chars, `0x4…`                 |
| `DEVJOCK_BEARER_TOKEN`           | Your DevJock login                                                                        | JWT                              |

Copy the value into a local temp file outside the repo, per [`secret-rotation.md` §2.1](./secret-rotation.md#21-compose-locally).

> **Don't paste the value into chat or screenshots.** Standard [`secret-rotation.md` §1.1](./secret-rotation.md#11-never-let-a-secret-value-reach-a-shared-surface) hygiene.

### Step 2 — Set the secret via `gh secret set`, on stdin

```bash
tr -d '\r\n' < ~/portal-keys/<secret>.txt | gh secret set <SECRET_NAME> --repo <owner>/<repo>
```

Pipe the value on stdin rather than passing `--body "$v"`: from Git Bash on Windows, MSYS silently rewrites path-like values (such as `/home/master/...`) into Windows paths, which breaks `CLOUDWAYS_APP_PATH`. `scripts/ops/set-deploy-secrets.sh` uses the same stdin pattern.

`tr -d '\r\n'` strips CRLF and any trailing newline, since most secrets are single-line values and a stray newline breaks consumers. Multi-line secrets (private keys, JSON blobs) must NOT go through `tr`; pipe the file directly: `gh secret set NAME --repo <owner>/<repo> < file`.

Confirm the set:

```bash
gh secret list --repo <owner>/<repo> | grep <SECRET_NAME>
```

The updated timestamp should read "just now". The value itself is never displayed.

### Step 3 — Trigger a verification run

**GH-ACTIONS-SECRET-UPDATE-DOES-NOT-TRIGGER-DEPLOY FOOTGUN** — setting a secret does not trigger any workflow. Verify the new value works end-to-end now, not on the next real merge.

For the secrets in the table above, the consumer is `Deploy Production`, which has a manual trigger:

```bash
gh workflow run "Deploy Production" --repo <owner>/<repo>
gh run watch --repo <owner>/<repo> $(gh run list --repo <owner>/<repo> --workflow="Deploy Production" --limit 1 --json databaseId --jq '.[].databaseId')
```

If your process requires every deploy to come from a CI-green push to `main`, merge an empty-commit PR through your normal review flow instead.

Wait for `conclusion: success`. If the run fails on a step that uses the rotated secret, the new value is wrong — roll back per §4. Note that `SENTRY_AUTH_TOKEN` and `DEVJOCK_BEARER_TOKEN` only gate optional steps: check that those steps ran (not skipped) and succeeded.

---

## 4. Rollback

If the verification run fails on a step consuming the rotated secret:

1. **Re-set the secret to the OLD value** from your password manager:
   ```bash
   printf '%s' '<OLD_VALUE>' | gh secret set <SECRET_NAME> --repo <owner>/<repo>
   ```
   (Prefer piping from a temp file over typing the value on the command line, which lands in shell history.) If the password manager was out of sync, you'll have to re-derive the old value from the upstream source, or roll forward by fixing the new one.
2. **Trigger another verification run** to confirm the workflow works again.
3. **Diagnose.** Common causes:
   - Trailing newline / CRLF in the new value.
   - The new token has a narrower scope than the old one.
   - The provider changed the value's format.

---

## 5. Smoke test (post-cutover)

The §3 Step 3 run is the primary verification. Also:

1. **Run the workflow a second time** to rule out a run that started before the change.
2. **Check the consuming step's log.** GitHub masks secret values as `***`; the step's exit code is the signal.
3. **Check every consumer.** If more than one workflow reads the same secret, trigger each.

---

## 6. Compromise path

If a secret is **definitively** compromised, the attacker has whatever that secret grants:

- `CLOUDWAYS_SSH_KEY` → shell access to the server; see [`ssh-key-rotation.md`](./ssh-key-rotation.md) §6 (and cascade-rotate every secret in `.env.production` if the attacker had time to read it).
- `CLOUDWAYS_HOST` / `CLOUDWAYS_USER` / `CLOUDWAYS_APP_PATH` → not secret on their own, but they tell an attacker where to aim; rotate the SSH key if they leaked alongside it.
- `SENTRY_AUTH_TOKEN` → the attacker can create or alter releases and read error data, within the token's scopes.
- `NEXT_PUBLIC_SENTRY_DSN` / `NEXT_PUBLIC_TURNSTILE_SITE_KEY` → public by design (shipped in the client bundle). "Compromise" means abuse such as fake error spam; rotate in the provider panel, then set the new value here and redeploy.
- `DEVJOCK_BEARER_TOKEN` → access to your DevJock account until the token expires; sign out / revoke in DevJock.

Stop-the-world rotation:

1. **Generate the new value** per §3 Step 1 — don't wait.
2. **Set the secret** per §3 Step 2.
3. **Trigger the verification run** per §3 Step 3, in parallel with the next steps.
4. **Audit GitHub Actions history for the leak window** (Actions → All workflows, filter by date). Look for runs you didn't trigger, unexpected `workflow_dispatch` actors, or unusual step durations.
5. **Audit the upstream provider's audit log** for the leak window (Sentry → Settings → Audit Log; your hosting panel's activity log).
6. **Write an incident note**: leak surface, timeline, provider audit findings, cascade rotations.

---

## 7. Footgun reference

The universal footguns are in [`secret-rotation.md` §4](./secret-rotation.md#4-footgun-reference) and apply here too.

| Footgun                                              | Symptom                                                                                                                                 | Fix                                                                                                                                                 |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GH-SECRETS-NO-OVERLAP-WINDOW**                     | Operator expects a dual-key window. GitHub has none — the new value replaces the old atomically.                                        | Plan around the atomic cutover. A run that started before Step 2 uses the old value (secrets are read at job start); runs after it use the new one. |
| **GH-SECRETS-NOT-READABLE-POST-SET**                 | The current value can't be recovered from GitHub for a rollback.                                                                        | Keep the password manager current; verify it in §2 before rotating. If it's missing, re-derive from the upstream provider.                          |
| **GH-ACTIONS-SECRET-UPDATE-DOES-NOT-TRIGGER-DEPLOY** | Operator sets a new value and assumes the next deploy will validate it. That deploy fails on a real PR, and the PR gets blamed.         | Run the §3 Step 3 verification immediately.                                                                                                         |
| **MSYS-PATH-MANGLING**                               | `gh secret set NAME --body "/home/..."` from Git Bash stores a Windows path; the deploy fails with a masked-path rsync error.           | Always pipe values on stdin (§3 Step 2).                                                                                                            |
| **REDACTION-MASKS-WRONG-VALUE**                      | A malformed secret (trailing newline, truncated) still shows as `***` in logs, so you can't tell "secret wrong" from "consumer broken". | Diagnose by the step's exit code and downstream effects (e.g. `Permission denied (publickey)` in the SSH step means the key is wrong).              |
| **CRLF-INJECTION-IN-MULTILINE-SECRETS**              | A multi-line secret copied via the Windows clipboard picks up CRLF line endings; the consumer fails to parse it.                        | Pipe multi-line secrets from a file with LF endings (`ssh-keygen` writes LF), or run them through `tr -d '\r'` first.                               |
| **WRONG-REPO**                                       | `gh secret set` without `--repo` lands the secret in whatever repo `gh` infers from the current directory.                              | Always pass `--repo <owner>/<repo>` explicitly.                                                                                                     |
| **VARIABLE-VS-SECRET-CONFUSION**                     | A value is stored under Actions **Variables** (plaintext, readable by anyone with repo read access) instead of **Secrets**.             | Use `gh secret set`, not `gh variable set`, and check the Secrets tab.                                                                              |
| **UNUSED-SECRET**                                    | A secret no workflow reads any more keeps getting rotated, wasting effort.                                                              | `grep -rl "secrets.<NAME>" .github/workflows/` before every rotation. If nothing reads it, delete it (`gh secret delete NAME`) instead.             |

---

## 8. FAQ

**Q: Do users need advance notice?**

A: No. These are infrastructure credentials; rotating them has no user-visible impact (except `NEXT_PUBLIC_*` values, which only change the next build).

**Q: What about runs in progress during the rotation?**

A: A run reads secrets at job start. A run that started before Step 2 keeps the old value; one that starts after gets the new value.

**Q: Can I rotate several secrets at once?**

A: Only if they're logically coupled (e.g. moving to a new server changes `CLOUDWAYS_HOST`, `CLOUDWAYS_USER` and `CLOUDWAYS_APP_PATH` together — use `scripts/ops/set-deploy-secrets.sh`). Otherwise rotate one at a time so a failure is unambiguous.

**Q: Repo secrets or environment secrets?**

A: The deploy job declares a `production` environment, and the secrets above are repo-level secrets. If you move a secret to environment scope, the command becomes `gh secret set NAME --env production`; the pattern is otherwise the same.

**Q: Can I use the GitHub web UI instead of `gh`?**

A: Yes — Settings → Secrets and variables → Actions supports add, update and delete. The CLI is easier to script and to log.

**Q: What if I lose admin access to the repo?**

A: You can't rotate any secret without it. Keep at least two people with admin access.

---

## 9. Test coverage

Secret consumption is exercised on every workflow run. The rotation itself is a manual operational event with no automated test; the §3 Step 3 verification run is the check.
