# Deploy SSH key rotation — dual-write coordinated playbook

> Companion: [`secret-rotation.md`](./secret-rotation.md) (parent runbook; placeholders like `<ssh-user>` and `<your-server-ip>` are defined there; §1.5 covers the dual-key transition pattern — **this credential uses a coordinated append-then-prune pattern instead**, see §1 below).
> Source of truth: the `SSH key setup` step in `.github/workflows/deploy-production.yml`, `~/.ssh/authorized_keys` of the deploy user on the server, the local `~/.ssh/portal_deploy` keypair, and the `CLOUDWAYS_SSH_KEY` repo secret.

This runbook is the procedure for rotating the ed25519 SSH keypair that authenticates GitHub Actions to the production server for every `Deploy Production` rsync + SSH step. The keypair is written to **two independent places**, and a rotation must update **both** in a coordinated way so old and new are both usable during the cutover:

1. **Server side:** the public key listed in `~/.ssh/authorized_keys` of `<ssh-user>` (the `CLOUDWAYS_USER` repo secret).
2. **GitHub Actions side:** the private key stored as `secrets.CLOUDWAYS_SSH_KEY`. The deploy workflow's `SSH key setup` step writes it to `~/.ssh/deploy_key` on the runner before every rsync + SSH.
3. **(Operator-side mirror)** the private key at `~/.ssh/portal_deploy` on the operator workstation for manual SSH access (runbook smoke tests, ops queries).

If the SSH keypair is **definitively** compromised, rotate immediately per §6 below. An attacker holding the private key can rsync arbitrary files into production, run arbitrary commands via SSH, and read `private_html/.env.production` (every secret in one place).

---

## 1. Why this is different from app-side / provider-atomic secrets

The §1.5 dual-key transition pattern in [`secret-rotation.md`](./secret-rotation.md#15-dual-key-transition-pattern-when-applicable) does not apply to SSH keypairs the way it does to TOTP / VAPID:

```
The SSH credential consists of:
  - A PRIVATE key (held by GitHub Actions + the operator)
  - A PUBLIC key (held by the server in authorized_keys)

These are MATCHED pairs (generated together) — not separate
"primary / secondary" surfaces. Both the private side (repo secret) AND the
public side (authorized_keys) need to know about the new keypair before a
deploy can use it.

authorized_keys accepts MULTIPLE public keys simultaneously (one per line;
SSH tries each). This is the safety net: append the NEW pubkey BEFORE
removing the OLD pubkey.

GitHub Actions' secret store holds a single value per name —
`secrets.CLOUDWAYS_SSH_KEY` is an atomic swap. Because the server accepts
both pubkeys during the overlap, the rotation is safe even though the repo
secret swaps atomically.

So the pattern is:
  1. Generate keypair locally.
  2. APPEND new pubkey to authorized_keys (old preserved; both active).
  3. SET new private key in the repo secret (atomic; replaces old).
  4. TRIGGER a deploy on a no-op commit; verify it succeeds with new key.
  5. REMOVE old pubkey from authorized_keys (only the new pubkey remains).

Step ordering matters: NEVER remove the old pubkey before Step 4 confirms
the new keypair end-to-end. Rollback (§4) re-sets the repo secret to the
old private key, so keep BOTH halves of the old keypair until the new one
is fully verified.
```

There is a brief overlap window where both pubkeys are active; the operator chooses which to use with `-i <key>` (GitHub Actions uses whichever value is in the secret). The window is operator-controlled — typically a few hours, long enough to confirm one full deploy cycle.

---

## 2. Pre-flight

Before you touch anything:

1. **Confirm the rotation reason.** Scheduled, on-suspicion (the private key reached a shared surface), staff-change (a contributor with key access left), or compromise (definitive leak — see §6).
2. **Open the repo's Actions secrets page** (`https://github.com/<owner>/<repo>/settings/secrets/actions`). Confirm `CLOUDWAYS_SSH_KEY` exists (you can't read its value; only confirm presence).
3. **Have hosting-panel access.** On a Cloudways-style managed server (example), the panel's server → Master Credentials / SSH keys screen is an alternative way to manage `authorized_keys` and is the recovery path if SSH access breaks (§6). The canonical path in this runbook is appending over SSH.
4. **Confirm the current key works.** `ssh -i ~/.ssh/portal_deploy <ssh-user>@<your-server-ip> 'whoami && date'` should succeed. If it doesn't, abort — you need a working old key to bootstrap the new one.
5. **Confirm `gh` CLI auth.** `gh auth status` shows the active account; it needs admin rights on the repo to write secrets. If not, abort.
6. **Pick a quiet window.** No user impact, but avoid a window where merged PRs are waiting to deploy.

---

## 3. Rotation (6 steps)

### Step 1 — Generate the new ed25519 keypair locally

```bash
ssh-keygen -t ed25519 -f ~/.ssh/portal_deploy_new -N "" -C "portal-deploy-rotated-$(date +%Y%m%d)"
```

- `-t ed25519` — modern curve; faster and smaller than RSA-4096.
- `-f ~/.ssh/portal_deploy_new` — write to a NEW filename; do NOT overwrite the existing key file yet.
- `-N ""` — empty passphrase (GitHub Actions can't enter passphrases during a deploy).
- `-C "portal-deploy-rotated-YYYYMMDD"` — a comment that makes the key easy to identify in `authorized_keys`.

This creates `~/.ssh/portal_deploy_new` (private) and `~/.ssh/portal_deploy_new.pub` (public).

### Step 2 — Append the new pubkey to authorized_keys (preserve the old)

Use the **existing** key to authenticate this append. First note the comment of the current key line (you will need it in Step 5):

```bash
ssh -i ~/.ssh/portal_deploy <ssh-user>@<your-server-ip> "awk '{print \$NF}' ~/.ssh/authorized_keys"
```

Then append:

```bash
NEW_PUBKEY=$(cat ~/.ssh/portal_deploy_new.pub)
ssh -i ~/.ssh/portal_deploy <ssh-user>@<your-server-ip> \
  "echo '$NEW_PUBKEY' >> ~/.ssh/authorized_keys && \
   chmod 600 ~/.ssh/authorized_keys && \
   wc -l ~/.ssh/authorized_keys && \
   grep -c 'portal-deploy' ~/.ssh/authorized_keys"
```

Expected: `wc -l` is one higher than before; the new line is present alongside the old one.

> **Do NOT replace the file outright.** AUTHORIZED_KEYS-ORDER-MATTERS FOOTGUN — replacing it drops the old pubkey and breaks the §4 rollback path. Append only.

> **Avoid the screenshot trap** ([`secret-rotation.md` §1.1](./secret-rotation.md#11-never-let-a-secret-value-reach-a-shared-surface)): public keys are not secret, but keep them out of chat and screenshots where you can.

> On a Cloudways-style server, keys added through the panel's SSH-key screen may be managed separately from keys appended by hand. Use one method consistently for this key.

### Step 3 — Update the GitHub Actions secret

Pipe the key file on stdin (the same way `scripts/ops/set-deploy-secrets.sh` does):

```bash
gh secret set CLOUDWAYS_SSH_KEY --repo <owner>/<repo> < ~/.ssh/portal_deploy_new
```

GitHub atomically replaces the old value. The next workflow run uses the new key.

> **GH-ACTIONS-SECRET-UPDATE-DOES-NOT-TRIGGER-DEPLOY FOOTGUN.** Setting the secret does NOT trigger any workflow. You MUST run a verification deploy (Step 4). Until then, the next genuine deploy is a gamble on the new key being correct.

### Step 4 — Trigger a verification deploy

Either run the workflow manually:

```bash
gh workflow run "Deploy Production" --repo <owner>/<repo>
```

or, if your process requires every deploy to come from a CI-green push to `main`, merge an empty-commit PR (`git commit --allow-empty -m "chore: verify deploy after SSH key rotation"`) through your normal review flow.

Watch the run:

```bash
gh run list --repo <owner>/<repo> --workflow="Deploy Production" --limit 1
```

Wait for `conclusion: success`. The `Rsync build artifacts` and `Install production deps, run migrations, run seeds, reload PM2` steps both use the key. If the new key is wrong (format, line endings, doesn't match the appended pubkey), one of those steps fails cleanly without touching production.

If the deploy succeeds, the new keypair is verified end-to-end. Proceed to Step 5.

If the deploy fails on SSH, roll back per §4 (re-set the secret to the old private key; don't touch authorized_keys yet) and debug.

### Step 5 — Remove the old pubkey from authorized_keys

Once Step 4 confirms the new keypair works, authenticate with the **new** key and remove only the old line. Replace `<old-key-comment>` with the comment you noted in Step 2:

```bash
ssh -i ~/.ssh/portal_deploy_new <ssh-user>@<your-server-ip> 'bash -s' <<'REMOTE'
set -euo pipefail
AK=~/.ssh/authorized_keys
BAK="$AK.bak.$(date +%s)"
cp "$AK" "$BAK"
grep -v '<old-key-comment>' "$BAK" > "$AK.new"
mv "$AK.new" "$AK"
chmod 600 "$AK"
wc -l "$AK"
REMOTE
```

Expected: `wc -l` decremented by 1. The `.bak.<timestamp>` backup stays on the server as a rollback safety net — shred it (as in [`secret-rotation.md` §2.6](./secret-rotation.md#26-shred-old-backup-once-smoke-tests-pass)) only after the §5 smoke test passes.

> Authenticate this step with the **new** key. Authenticating with the old key means removing the key your session is using — survivable, but unnecessarily risky.

### Step 6 — Promote the new local key + clean up

On the operator workstation:

```bash
# Move the old key aside as a labeled rollback artifact:
mv ~/.ssh/portal_deploy ~/.ssh/portal_deploy.OLD-$(date +%Y%m%d)
# Promote the new key into the canonical filename:
mv ~/.ssh/portal_deploy_new ~/.ssh/portal_deploy
mv ~/.ssh/portal_deploy_new.pub ~/.ssh/portal_deploy.pub
chmod 600 ~/.ssh/portal_deploy
chmod 644 ~/.ssh/portal_deploy.pub
```

> **LOCAL-OLD-KEY-LEAVE-FOR-ROLLBACK FOOTGUN.** Do NOT delete `~/.ssh/portal_deploy.OLD-YYYYMMDD` immediately. Keep it for at least 30 days in case something downstream turns out to reference the old key. Then delete it securely (Windows: overwrite per [`secret-rotation.md` §2.5](./secret-rotation.md#25-local-cleanup); Linux/macOS: `shred -uvz -n 3 ~/.ssh/portal_deploy.OLD-YYYYMMDD`).

Update your password manager with the new private key, and add a rotation-log entry (see [`secret-rotation.md` §5](./secret-rotation.md#5-after-every-rotation)): date, reason, who, old → new key comment, overlap duration, smoke-test result, and the date the archived old key will be shredded.

---

## 4. Rollback

If the Step 4 verification deploy fails on SSH authentication:

1. **Restore the repo secret to the OLD private key:**
   ```bash
   gh secret set CLOUDWAYS_SSH_KEY --repo <owner>/<repo> < ~/.ssh/portal_deploy
   ```
   (The old key file is still at the canonical path at this point — Step 6 hasn't run.)
2. **Trigger another verification deploy** to confirm the pipeline works again.
3. **Leave the new pubkey in authorized_keys** — it's harmless until the next attempt.
4. **Diagnose the failure.** Common causes:
   - Line-ending mismatch in the secret (CRLF vs LF).
   - The pubkey wasn't actually appended (re-check Step 2's output).
   - The new private key's format is off (compare `ssh-keygen -y -f ~/.ssh/portal_deploy_new` with `~/.ssh/portal_deploy_new.pub`).

If Step 5 surfaces a problem AFTER Step 4 succeeded, restore `authorized_keys` from the `.bak.<timestamp>` backup. The new key still works; restoring just brings back the overlap.

---

## 5. Smoke test (post-cutover)

The Step 4 verification deploy is the primary check. Additional probes:

**Probe A — direct SSH with the new key:**

```bash
ssh -i ~/.ssh/portal_deploy <ssh-user>@<your-server-ip> 'whoami && date && hostname'
```

Expected: success, printing `<ssh-user>`, the current date and the server hostname.

**Probe B — the old key is rejected** (after Step 5):

```bash
ssh -i ~/.ssh/portal_deploy.OLD-YYYYMMDD <ssh-user>@<your-server-ip> 'whoami' 2>&1
```

Expected: `Permission denied (publickey).`

**Probe C — the next real deploy.** Watch the next `Deploy Production` run after a genuine merge. If it fails on SSH, something regressed after Step 4.

---

## 6. Compromise path — when you can't wait through the overlap

If the SSH private key is **definitively** compromised (committed to a public repo, on a stolen laptop without disk encryption, exposed in a third-party leak), the attacker has shell access to the production server as the deploy user. Do a stop-the-world rotation:

1. **Generate the new keypair** per Step 1.
2. **Remove the compromised pubkey FIRST, before adding the new one.** This severs the attacker's access immediately, but it also means you can't SSH in with the old key to fix things. Use your host's out-of-band key management (on a Cloudways-style server: the panel's Master Credentials / SSH-key screen; otherwise the provider's web console) to:
   - add the new pubkey, then
   - remove the compromised pubkey.
3. **Update the repo secret** per Step 3.
4. **Run a verification deploy** per Step 4.
5. **Review the host's SSH access logs** for the leak window (panel monitoring, `/var/log/auth.log`, or your provider's support). Look for sessions from unexpected IPs.
6. **Check `.env.production` for tampering.** Compare its `md5sum` with the value you recorded after the last rotation. If it changed and you can't explain why, treat it as evidence of attacker write access:
   - restore from a host backup taken before the leak, and
   - rotate every secret in `.env.production` (treat all as compromised).
7. **Write an incident note**: leak surface, timeline, log-review findings, and any cascade rotations.

This is the only rotation where the compromise path involves a brief "no key" state. The hosting panel (or provider console) is the recovery path — do not rely on SSH alone for a compromise rotation.

---

## 7. Footgun reference

The universal footguns are in [`secret-rotation.md` §4](./secret-rotation.md#4-footgun-reference) and apply here too.

| Footgun                                              | Symptom                                                                                                                                                          | Fix                                                                                                                                                                                                    |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **SSH-AUTHORIZED_KEYS-ORDER-MATTERS**                | Operator REPLACES authorized_keys with just the new pubkey. The old pubkey is gone, rollback is broken, and if the new key fails you can't SSH in to fix it.     | Append only. Never use `>` on authorized_keys — always `>>`. Step 2 uses `>>` explicitly.                                                                                                              |
| **GH-ACTIONS-SECRET-UPDATE-DOES-NOT-TRIGGER-DEPLOY** | Operator sets the new secret and assumes the next deploy will validate it. That deploy may be days away, and its failure gets blamed on the PR's actual changes. | Run the Step 4 verification deploy immediately after setting the secret.                                                                                                                               |
| **LOCAL-OLD-KEY-LEAVE-FOR-ROLLBACK**                 | Operator deletes the old local key right after Step 6, then discovers a script that still referenced it.                                                         | Keep `~/.ssh/portal_deploy.OLD-YYYYMMDD` for 30+ days. Delete securely only once you're confident nothing uses it.                                                                                     |
| **STALE-KNOWN-HOSTS**                                | The host migrates the server (new IP or host key). SSH reports "REMOTE HOST IDENTIFICATION HAS CHANGED" and refuses to connect.                                  | `ssh-keygen -R <your-server-ip>` then `ssh-keyscan -H <your-server-ip> >> ~/.ssh/known_hosts` (verify the fingerprint out-of-band). The workflow runs `ssh-keyscan` on every run, so CI is unaffected. |
| **KEY-MATERIAL-LOGGING**                             | Operator pastes the private key into a chat for "quick coordination". The chat is now a leak surface for the life of the message and its backups.                | The private key lives only in the password manager, the repo secret, and the local `~/.ssh/` file. Transfer it by file or stdin (Step 3), never copy-paste.                                            |
| **WRONG-USER**                                       | The new pubkey is appended to the wrong account's authorized_keys (root, or a different app user), breaking the deploy.                                          | Always connect as `<ssh-user>` (the `CLOUDWAYS_USER` secret) and check the path in the `wc -l` output.                                                                                                 |
| **PANEL-UI-DRIFT**                                   | During a compromise rotation the hosting panel's SSH-key screen doesn't look like the runbook describes.                                                         | Panel UIs change. Follow the panel's current SSH-key flow and update this runbook afterwards; don't let UI drift block a security-critical rotation.                                                   |

---

## 8. FAQ

**Q: Do users need advance notice?**

A: No. The deploy key has no user-facing impact. A botched rotation delays deploys; the running site is unaffected.

**Q: Is the rotation zero-downtime?**

A: Yes. The pipeline may stall for a few minutes if the verification deploy fails and needs rollback, but the running portal keeps serving the existing build throughout.

**Q: Why ed25519 instead of RSA?**

A: ed25519 is the modern default for SSH: faster signing, smaller keys, security equivalent to RSA-3072. Don't downgrade to RSA without a specific reason.

**Q: Can I rotate the SSH key at the same time as other secrets?**

A: Technically yes; practically no. Each rotation has its own failure mode and rollback. Bundling them makes a failed deploy ambiguous. Rotate one credential at a time.

**Q: What if someone with key access leaves the team?**

A: Treat their last day as the trigger and rotate per §3 within 24 hours. You can generate the new key beforehand; land the rotation at or after their departure.

**Q: Does the secret need a trailing newline?**

A: Piping the key file on stdin (Step 3) stores it as-is, including its trailing newline. The workflow writes it with `echo "${{ secrets.CLOUDWAYS_SSH_KEY }}" > ~/.ssh/deploy_key`, which also ends the file with a newline. If you ever switch to a passphrase-protected key, revisit this path.

**Q: Does `known_hosts` need rotating too?**

A: Only if the server's host key changes (e.g. a server migration). A routine key rotation does not change it — see STALE-KNOWN-HOSTS in §7.

---

## 9. Test coverage

The SSH deploy path is exercised end-to-end on every `Deploy Production` run. The rotation itself is a manual operational event with no automated test; the Step 4 verification deploy and the §5 probes are the verification.
