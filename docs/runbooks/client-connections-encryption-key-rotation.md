# CLIENT_CONNECTIONS_ENCRYPTION_KEY — provisioning and dual-key rotation playbook

> Companions: [`client-connections-substrate.md`](./client-connections-substrate.md) (the vault this key protects), [`totp-encryption-key-rotation.md`](./totp-encryption-key-rotation.md) (the sibling AES-256-GCM dual-key pattern this mirrors), [`secret-rotation.md`](./secret-rotation.md) (parent; §1.5 dual-key transition + §2 file-based push).
>
> Source of truth: `packages/shared/src/client-connection-crypto.ts`, `packages/db/reencrypt-client-connections.ts`, `packages/db/verify-client-connections-keyid.ts`.

`CLIENT_CONNECTIONS_ENCRYPTION_KEY` is the dedicated AES-256-GCM key that wraps every integration credential stored in `client_connections.encrypted_access_token` / `encrypted_refresh_token`. It is separate from `TOTP_ENCRYPTION_KEY` on purpose: a leak of one vault's key must not expose the other.

This runbook covers:

1. **First provisioning** on a new install (§2).
2. **Rotation** of the key once credentials are stored (§3), using a same-domain secondary slot (`CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY`) and a read-back-verified re-encrypt script.

---

## 1. How the code uses the key

- **Mandatory and sole decryptor.** When `CLIENT_CONNECTIONS_ENCRYPTION_KEY` is unset the vault is **dormant**: `isClientConnectionsVaultConfigured()` returns false and `/admin/connections` refuses to save credentials. Decrypt with no key configured throws `InvalidEncryptionKeyError` — there is never a hard-coded default, and the vault never borrows another domain's key.
- **Key ids are meaningful.** Every write stamps `encryption_key_id` with `CLIENT_CONNECTIONS_DEDICATED_KEY_ID` (currently `'cc-dedicated-v1'`). Bumping the `-vN` suffix is how a rotation tells key generations apart without a schema change.
- **Decrypt is key-id-aware and dual-key.** `decryptClientConnectionToken(blob, env, encryptionKeyId)` builds the set of configured keys (the primary plus the optional secondary), orders attempts by the row's stored `encryption_key_id`, and tries each, catching `DecryptionFailedError` between attempts. A malformed-blob error (not a key mismatch) propagates immediately.
- **The secondary slot** (`CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY`) is unset in steady state. It holds the previous key only during a rotation window; encrypt never uses it. Rows it should match carry `CLIENT_CONNECTIONS_SECONDARY_KEY_ID`.

> **IRREVERSIBILITY CAVEAT.** A row encrypted under the key can ONLY be read with that key (or, during a rotation window, the matching secondary). Unsetting `CLIENT_CONNECTIONS_ENCRYPTION_KEY` once credentials exist breaks every connection read. **Losing the key makes every stored credential unrecoverable** — keep a copy in your password manager from the moment you set it. Recovery without it means re-entering each credential by hand.

---

## 2. First provisioning (new install)

Do this before anyone saves a credential on `/admin/connections`. If you built `.env.production` with `scripts/ops/gen-env-production.mjs`, the key is already generated — skip to step 2 and just make sure it is in your password manager.

1. **Generate the key:**
   ```bash
   openssl rand -base64 32
   ```
   Don't paste the value into chat or any shared surface.
2. **Store a copy in your password manager** (disaster recovery — see the caveat above).
3. **Add it to `.env.production`** on the server using the file-based push in [`secret-rotation.md`](./secret-rotation.md) §2:
   ```
   CLIENT_CONNECTIONS_ENCRYPTION_KEY="<NEW_KEY>"
   ```
4. **Restart the PM2 processes** so they pick up the env (see [`secret-rotation.md`](./secret-rotation.md) §1.3 — delete + start, or `pm2 startOrReload ecosystem.config.js --update-env`), then confirm the variable NAME reached each process without printing the value:
   ```bash
   for pid in $(pgrep -f 'client-'); do
     tr '\0' '\n' < /proc/$pid/environ | grep -m1 '^CLIENT_CONNECTIONS_ENCRYPTION_KEY=' | cut -d= -f1
   done
   ```
5. **Check the admin page.** `/admin/connections` should show the token vault KPI as **Configured**.

If credentials were saved under a different key in the past (for example you are moving an existing database to a new server), carry the old key over exactly — or follow §3 to move rows onto a new one.

---

## 3. Rotating the key (same-domain dual-key transition)

The transition uses a primary/secondary pair — `CLIENT_CONNECTIONS_ENCRYPTION_KEY` (new) + `CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY` (previous, readable during the window) — exactly like [`totp-encryption-key-rotation.md`](./totp-encryption-key-rotation.md). Unlike TOTP, the window is short: a bulk re-encrypt script moves every row at once, so the secondary can be dropped immediately afterwards.

### Pre-flight

1. Confirm the reason: scheduled / on-suspicion / compromise.
2. Have your rotation log and password manager open. The CURRENT key must already be in your password manager — it becomes the secondary.
3. Create a scratch file outside the repo for the new values.
4. Run the read-only integrity check (§5) and confirm every encrypted row carries the current key id.
5. Baseline count of rows that will be touched:
   ```sql
   SELECT COUNT(*) FROM client_connections
    WHERE encrypted_access_token IS NOT NULL OR encrypted_refresh_token IS NOT NULL;
   ```

### Step 1 — Generate the new key

```bash
openssl rand -base64 32
```

### Step 2 — Bump the key-id constants (code change)

In `packages/shared/src/client-connection-crypto.ts`:

- set `CLIENT_CONNECTIONS_SECONDARY_KEY_ID` to the CURRENT value of `CLIENT_CONNECTIONS_DEDICATED_KEY_ID` (for example `'cc-dedicated-v1'`), then
- bump `CLIENT_CONNECTIONS_DEDICATED_KEY_ID` to the next generation (for example `'cc-dedicated-v2'`).

Ship it through a normal pull request and deploy. **Deploy before touching data**: confirm the running build includes the change (for example the `gitSha` reported by `/api/health`) before Step 3.

### Step 3 — Set the new primary and the old key as secondary

In `.env.production` (double-quote both values), via [`secret-rotation.md`](./secret-rotation.md) §2:

```
CLIENT_CONNECTIONS_ENCRYPTION_KEY="<NEW_KEY>"
CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY="<OLD_KEY>"
```

Take `<OLD_KEY>` from your password manager. Restart PM2 and verify both names reached every process (the probe in §2 step 4). New writes now stamp the new id; existing rows still decrypt via the secondary.

### Step 4 — Re-encrypt: dry run first

`packages/db/reencrypt-client-connections.ts` creates its own short-lived DB connection, re-encrypts every row with at least one encrypted column under the primary key, and exits. It is **dry-run by default**.

Run it on the server from `packages/db`, with production env loaded (paths are examples for a layout where the app lives in `public_html/` and the env file in a sibling `private_html/`):

```bash
ssh -i ~/.ssh/<deploy-key> <deploy-user>@<your-server-ip> 'bash -lc "
  cd <app-root>/public_html/packages/db
  set -a && . ../../../private_html/.env.production && set +a
  pnpm exec tsx reencrypt-client-connections.ts        # DRY-RUN: count + per-row plan, NO writes
"'
```

(If the script isn't present in the deployed tree, copy it up with `scp` first and remove the copy afterwards.)

The dry run prints a per-row plan (`to-migrate` / `already-migrated` / `decrypt-error`) and a summary. **If it reports any `decrypt-error`, it aborts with zero writes — stop and investigate** (a row encrypted under a key that is not configured). `to-migrate` should equal your baseline count.

> **Mixed-state rows.** A row stamped with the new id whose refresh token is still on the old key shows as `to-migrate`, not `already-migrated` — that's correct. A row counts as migrated only when EVERY present column decrypts under the primary key alone.

### Step 5 — Re-encrypt: apply

```bash
ssh -i ~/.ssh/<deploy-key> <deploy-user>@<your-server-ip> 'bash -lc "
  cd <app-root>/public_html/packages/db
  set -a && . ../../../private_html/.env.production && set +a
  pnpm exec tsx reencrypt-client-connections.ts --apply
  ls -1 cc-reencrypt-backup-*.json
"'
```

`--apply` first writes a **ciphertext backup** of the original columns (`cc-reencrypt-backup-<stamp>.json`), then for each row: re-encrypts under the primary key, verifies the new blob decrypts back to the original plaintext BEFORE the write, updates the row and stamps the new key id, then re-reads the row and decrypts again AFTER the write. It prints `migrated+verified N/M`. It never logs plaintext or key material.

**Copy the backup file off the server, then delete it there** (it is ciphertext, but still sensitive, and must not linger in the app directory):

```bash
scp -O <deploy-user>@<your-server-ip>:<app-root>/public_html/packages/db/cc-reencrypt-backup-*.json ~/portal-keys/
ssh <deploy-user>@<your-server-ip> 'rm -f <app-root>/public_html/packages/db/cc-reencrypt-backup-*.json'
```

### Step 6 — Verify

1. **Re-run the dry run** — it must report `to-migrate=0`, `already-migrated=<baseline>`, `decrypt-error=0`.
2. **Run the integrity check** (§5) — every encrypted row at the new id.
3. **Confirm the stamp** directly if you like:
   ```sql
   SELECT encryption_key_id, COUNT(*) FROM client_connections
    WHERE encrypted_access_token IS NOT NULL OR encrypted_refresh_token IS NOT NULL
    GROUP BY encryption_key_id;
   ```
4. **Live read still works** — exercise whatever feature reads the stored credential.

### Step 7 — Drop the secondary

Remove `CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY` from `.env.production` and restart PM2. Update your password manager (new key in, old key deleted). Add a rotation-log entry (§7 sample).

### Compromise variant

Skip the niceties: generate and set the new primary, set the old key as the secondary only long enough to run the re-encrypt apply, confirm every row is on the new id, then drop the secondary and delete the old key immediately. Also rotate the stored third-party credentials themselves if the attacker could have read the database.

---

## 4. Rollback and restore

- **Before the re-encrypt apply:** revert `.env.production` from its backup and redeploy the previous commit (the key-id constants). Nothing has been rewritten yet.
- **After the apply:** do **NOT** unset the new key — rows stamped with the new id would become unreadable. To revert the data, restore from the ciphertext backup. Its shape is `{ takenAt, rows: [{ id, provider, encryption_key_id, encrypted_access_token, encrypted_refresh_token }] }`; update each row back to its recorded blobs and key id (one statement per row, keyed by `id`). Then put the old key back as the primary (and the matching constants), and the rows decrypt again.

---

## 5. Read-only integrity check

`packages/db/verify-client-connections-keyid.ts` is a pure read (one grouped `SELECT`, no writes). It confirms every row with an encrypted column carries an acceptable `encryption_key_id` for the current configuration: the primary id only in steady state, or the primary or secondary id during a rotation window. Exit codes: `0` clean, `1` at least one violation, `2` misconfiguration (no DB URL or no key). Run it the same way as the re-encrypt script:

```bash
cd <app-root>/public_html/packages/db
set -a && . ../../../private_html/.env.production && set +a
pnpm exec tsx verify-client-connections-keyid.ts
```

Run it before and after every rotation.

---

## 6. Footguns

| Footgun                | Symptom                                                                                                               | Fix                                                                                                                             |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **DEPLOY-AFTER-KEY**   | Setting the new key before the bumped key-id constants are deployed: new writes and old rows carry the same id.       | Deploy the Step 2 change first; confirm the running build; only then change env.                                                |
| **UNSET-KEY**          | Unsetting the primary key after credentials exist breaks every connection read (`InvalidEncryptionKeyError`).         | Don't. Roll back by restoring from backup (§4), never by unsetting.                                                             |
| **PLAIN-RELOAD**       | `pm2 reload` without `--update-env` doesn't pick up the new env; the key never reaches the process.                   | Delete + start, or `pm2 startOrReload ecosystem.config.js --update-env`, then verify via `/proc/<pid>/environ` (names only).    |
| **SKIP-DRY-RUN**       | Applying without a dry run hides a `decrypt-error` until mid-run.                                                     | Always dry-run first. The script also fails closed on any decrypt error before writing.                                         |
| **BACKUP-LEFT-ON-BOX** | The ciphertext backup lingers in the app directory and is overwritten or exposed on the next deploy.                  | Copy it off the server and delete it immediately after the apply.                                                               |
| **LOST-KEY**           | The key is the sole decryptor; losing it (with no password-manager copy) makes every stored credential unrecoverable. | Store it in your password manager when you set it. Never remove it without first restoring or re-entering rows under a new key. |

---

## 7. Test coverage and rotation-log sample

- `packages/shared/src/client-connection-crypto.test.ts` — the key matrix: mandatory primary, secondary slot, rotation transition, attempt ordering by key id, mislabeled hint, tamper / wrong key, malformed blob.
- `packages/shared/src/client-connection-vault-guard.test.ts` — a permanent guard that fails CI if the vault decrypt path ever references `TOTP_ENCRYPTION_KEY`, plus the integrity predicate's contract.
- `packages/db/src/client-connections.test.ts` — the table helpers.

Sample rotation-log entry:

```markdown
## YYYY-MM-DD — `CLIENT_CONNECTIONS_ENCRYPTION_KEY` rotation (vN → vN+1)

- **Secret(s):** `CLIENT_CONNECTIONS_ENCRYPTION_KEY` (primary), `CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY` (transient)
- **Reason:** scheduled / on-suspicion / compromise
- **Performed by:** <name>
- **Shape:** 44 chars → 44 chars (32-byte base64)
- **Steps:** bump key-id constants (PR + deploy) → new primary + old secondary → re-encrypt dry run (N rows) → apply (migrated+verified N/N) → integrity check clean → live read OK → secondary dropped
- **Backup:** cc-reencrypt-backup-<stamp>.json (copied off the server and deleted there)
```
