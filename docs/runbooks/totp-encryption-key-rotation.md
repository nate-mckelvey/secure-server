# TOTP_ENCRYPTION_KEY rotation — dual-key transition playbook

> Companion: [`secret-rotation.md`](./secret-rotation.md) (parent runbook covering all secrets; §1.5 describes the dual-key transition pattern shared with VAPID rotation).
> Source-of-truth code: `packages/shared/src/encryption.ts`, `apps/web/lib/totp-encryption-key.ts`, `apps/web/app/auth/2fa/actions.ts`, `apps/web/app/account/security/2fa/disable/confirm/actions.ts`.

This runbook is the **zero-decrypt-failure procedure** for rotating `TOTP_ENCRYPTION_KEY` — the AES-256-GCM symmetric key that wraps every TOTP shared secret in `user_2fa_secrets.encrypted_secret`. Use it for any rotation where decrypt continuity matters (essentially all of them: a missed decrypt locks users out of TOTP sign-in and forces a recovery-code or admin reset).

If you're here because `TOTP_ENCRYPTION_KEY` may have leaked: rotate immediately per §7 below. The decrypt-failure risk during a stop-the-world swap is real but smaller than the leaked-key risk.

---

## 1. Why a dual-key transition

A TOTP secret is encrypted at enrollment time with whatever key was canonical then. The encrypted blob carries no key-id annotation (the `encryption_key_id` column exists but always holds `'default'`). Rotating the key in a single env-var swap means the next sign-in for every TOTP-enrolled user fails GCM auth-tag verification → `TwoFactorDecryptionFailedError` → the user is told their code is wrong (the real cause is unrecoverable without the old key).

The fix: two env vars during the rotation window — `TOTP_ENCRYPTION_KEY` (primary, used for all new encrypts) and `TOTP_ENCRYPTION_KEY_SECONDARY` (the previous key, kept readable as a fallback). The decrypt sites call `decryptWithFallback({primaryKey, secondaryKey})`, which tries the primary first and, on a GCM auth-tag mismatch with a secondary present, retries with the secondary.

```
Wiring:
  packages/shared/src/encryption.ts        ← decryptWithFallback + loadTotpEncryptionKeySecondaryFromEnv
  apps/web/lib/totp-encryption-key.ts      ← getTotpEncryptionKeySecondaryOrNull (cached, tri-state)
  apps/web/app/auth/2fa/actions.ts         ← sign-in verify calls decryptWithFallback
  apps/web/app/account/security/2fa/disable/confirm/actions.ts
                                           ← disable-confirm calls decryptWithFallback

Steady-state behavior (TOTP_ENCRYPTION_KEY_SECONDARY unset):
  - secondaryKey is null
  - decryptWithFallback delegates to plain decrypt()

Rotation-window behavior (TOTP_ENCRYPTION_KEY_SECONDARY set):
  - primary tried first; secondary tried on GCM auth-tag failure
  - usedKey discriminator returned (callers can log / re-encrypt)
```

The runbook below toggles the env vars over a 30-day transition window.

---

## 2. Pre-flight

Before you touch anything:

1. **Confirm the rotation reason.** Scheduled (see [`docs/security-baseline.md`](../security-baseline.md)), on-suspicion (the value reached a shared surface), or compromise (definitive leak — see §7). The procedure for the first two is identical; the third skips the overlap and does a stop-the-world swap.
2. **Have your rotation log open** (a private, append-only record kept outside the repo). You'll add an entry at the end.
3. **Have your password manager open.** You'll store the new value there too.
4. **Local temp file.** Create a scratch file outside the repo (for example `~/portal-keys/rotation-YYYYMMDD-totp.txt`). You'll write env updates there before pushing via [`secret-rotation.md`](./secret-rotation.md) §2.
5. **Confirm the deployed code has the fallback.** `decryptWithFallback` must be present in the running build (it is in this repo; only matters if you run an old fork).
6. **Active-user count.** Pull a rough count of TOTP-enrolled users so the window monitoring (§5) has a denominator:
   ```sql
   SELECT COUNT(*) FROM user_2fa_secrets WHERE disabled_at IS NULL;
   ```
   If it's small, sign-ins during the 30-day window cover the active base comfortably; if it's large (10k+), consider the bulk re-encrypt in §6 before Step 7.

---

## 3. Dual-key transition (7 steps)

### Step 1 — Generate the new key

```bash
openssl rand -base64 32
```

The output is the NEW key. Copy it into your local temp file under the rotation-window env var name:

```
TOTP_ENCRYPTION_KEY_SECONDARY=<NEW_KEY>
```

> **Don't paste the value into chat or any shared surface.** Standard [`secret-rotation.md`](./secret-rotation.md) §1.1 hygiene.

### Step 2 — Stage the NEW key as the SECONDARY (env-reader smoke phase)

The transition has two phases:

- **Phase A (Steps 2–3):** OLD primary, NEW secondary. Every existing blob decrypts on the primary (no fallback needed). The new secondary is unused but proves the env reader is wired without a typo.
- **Phase B (Steps 4–5):** NEW primary, OLD secondary. New encrypts use the new key. Existing blobs (old key) decrypt via the secondary fallback.

Push the temp file to `.env.production` using the file-based push in [`secret-rotation.md`](./secret-rotation.md) §2. Hard-reset PM2 per §2.4.

After restart, check the env var names the new process sees (names only):

```bash
ssh -i ~/.ssh/<deploy-key> <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
NEWPID=$(pm2 pid client-web)
tr '\0' '\n' < /proc/$NEWPID/environ | cut -d= -f1 | sort | grep -E '^TOTP_'
REMOTE
```

Expected output:

```
TOTP_ENCRYPTION_KEY
TOTP_ENCRYPTION_KEY_SECONDARY
```

### Step 3 — Smoke-test Phase A (decrypt still works on primary)

Have a test user sign in with their TOTP code. Expected: sign-in succeeds. (The call sites don't record which key matched; add a Sentry breadcrumb with `usedKey` if you want to observe the fallback.)

If sign-in fails:

- Decrypt/config error → a typo in the SECONDARY value tripped `InvalidEncryptionKeyError` on first access. Check value lengths without printing values: `awk -F= 'NF>=2 {val=$0; sub(/^[^=]*=/,"",val); print NR": "$1" len="length(val)}' <app-root>/private_html/.env.production | grep TOTP_` — both should be 44 chars (32 bytes base64).
- Anything else → roll back per §4.

### Step 4 — Promote NEW to primary, OLD to secondary

Edit your local temp file:

```
TOTP_ENCRYPTION_KEY=<NEW_KEY>
TOTP_ENCRYPTION_KEY_SECONDARY=<OLD_KEY>
```

(Take `<OLD_KEY>` from your password manager's pre-rotation entry, NOT from a `cat` of the env file.)

Push using [`secret-rotation.md`](./secret-rotation.md) §2. In the §2.3 remote script, drop the old lines before appending the new pair:

```bash
sed -i.preroll '/^TOTP_ENCRYPTION_KEY=/d; /^TOTP_ENCRYPTION_KEY_SECONDARY=/d' /tmp/env.new
tr -d '\r' < /tmp/portal-update.txt >> /tmp/env.new
```

Hard-reset PM2 per §2.4. Verify env names with the Step 2 probe.

### Step 5 — Smoke-test Phase B (existing blob → fallback path)

The same test user signs in again. Their blob was encrypted with the OLD key (now the secondary). `decryptWithFallback` tries the primary (NEW), fails the GCM auth tag, tries the secondary (OLD), succeeds.

If sign-in fails:

- `TwoFactorDecryptionFailedError` → either both keys are wrong (values swapped) or the OLD value differs from what your password manager holds. Check, and restore from the `.env.production.bak.${TS}` backup per §4 if needed.
- `TwoFactorMisconfiguredError` → a typo in one of the env vars (a key-shape failure).

Also enroll a brand-new TOTP user (`/account/security/2fa/enroll` → scan QR → verify code). New enrollments encrypt with the NEW primary.

### Step 6 — Transition window (30 days)

The decrypt sites use the plaintext but do **not** write the row back re-encrypted with the new key. So during the window every old-key row keeps working via the fallback, and after Step 7 any row still on the old key stops decrypting. Users affected after Step 7 recover with a recovery code or an admin 2FA reset and then re-enroll.

If that is too much friction for your user base, run a one-off bulk re-encrypt before Step 7 (§6). No script ships for this; the shape is:

```
for each row in user_2fa_secrets where disabled_at IS NULL:
  plaintext = decryptWithFallback({ primaryKey, secondaryKey, blob })
  UPDATE encrypted_secret = encrypt(plaintext, primaryKey)
```

Run it on the server with production env loaded, and audit-log it.

Monitor during the window:

```sql
-- Rough proxy for "how many TOTP users have signed in since the rotation"
SELECT COUNT(DISTINCT actor_user_id)
  FROM audit_log
 WHERE action_type = 'user.two_factor.verified'
   AND created_at > '<ROTATION_TIMESTAMP>';
```

When 30 days have passed (or a bulk re-encrypt has covered every row), proceed to Step 7.

### Step 7 — Drop the SECONDARY

Push the removal; in the §2.3 remote script drop the line:

```bash
sed -i.preroll '/^TOTP_ENCRYPTION_KEY_SECONDARY=/d' /tmp/env.new
```

Hard-reset PM2. Verify with the probe: `TOTP_ENCRYPTION_KEY` present, `TOTP_ENCRYPTION_KEY_SECONDARY` absent.

Update your password manager:

- `TOTP_ENCRYPTION_KEY` → new value.
- Old key → **delete it**. Once Step 7 lands no decrypt path uses it; keeping it is just a leak surface.

Add a rotation-log entry. Sample:

```markdown
## YYYY-MM-DD — `TOTP_ENCRYPTION_KEY` rotation (dual-key 30-day transition)

- **Secret(s):** `TOTP_ENCRYPTION_KEY` (primary), `TOTP_ENCRYPTION_KEY_SECONDARY` (transient)
- **Reason:** scheduled / on-suspicion / compromise
- **Performed by:** <name>
- **Shape change:** 44 chars → 44 chars (32-byte base64; unchanged shape)
- **Transition window:** YYYY-MM-DD → YYYY-MM-DD (30 days)
- **Smoke test:** Step 3 + Step 5 (sign-in + new enroll) + window monitoring (N/M active TOTP users signed in) + post-drop sign-in
- **Notes:** bulk re-encrypt run? yes/no
```

---

## 4. Rollback

If Step 3 or Step 5 fails, or Sentry shows a sustained spike of `TwoFactorDecryptionFailedError` during the window:

1. **Revert the env file.** The [`secret-rotation.md`](./secret-rotation.md) §2.3 push leaves a `${ENV}.bak.${TS}` backup. Restore it:
   ```bash
   ssh -i ~/.ssh/<deploy-key> <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
   set -euo pipefail
   ENV=<app-root>/private_html/.env.production
   LATEST_BAK=$(ls -1t "${ENV}.bak."* | head -n1)
   cp "$LATEST_BAK" "$ENV"
   chmod 600 "$ENV"
   md5sum "$ENV" "$LATEST_BAK"
   REMOTE
   ```
2. **Hard-reset PM2** ([`secret-rotation.md`](./secret-rotation.md) §1.3).
3. **Re-verify with the OLD primary** — the test user signs in successfully.

Then write an incident note: which step failed, symptoms, mitigations.

---

## 5. Verification beyond the synthetic user

The §3 probes confirm the round-trip for one user. To confirm health across the active base during the window:

1. **Sentry.** Watch 2FA verify failures for the rotation window. A spike correlated with the Step 4 restart points to a misconfigured secondary.
2. **Audit log.** Compare `user.two_factor.verified` vs `user.two_factor.verify_failed` counts for the 7 days before vs after the rotation. A sustained rise in failures means real users are being locked out.
3. **Support inbox.** Spot-check for "authenticator code not working" reports during the window.

---

## 6. Window-only vs bulk re-encrypt — tradeoffs

| Approach                      | Coverage                                                      | Effort                                       | When to use                                                             |
| ----------------------------- | ------------------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------- |
| Window only (default)         | Every row works during the window; old rows fail after Step 7 | Zero ops cost beyond monitoring              | Small-to-medium user bases; scheduled rotations                         |
| Bulk re-encrypt before Step 7 | Every active row, regardless of sign-in cadence               | One-off script run on the server + audit row | Large user bases; when you want zero users to hit recovery after Step 7 |

---

## 7. Compromise path — when you can't wait 30 days

If `TOTP_ENCRYPTION_KEY` is **definitively** compromised (committed to a public repo, leaked to a third party, found in attacker-accessible logs), the 30-day window is a luxury you can't afford. Options:

- **Preferred if you can run it quickly:** stage the dual-key setup (Steps 1, 4), run the bulk re-encrypt (§6), then immediately drop the secondary (Step 7). Users notice nothing.
- **Stop-the-world:**
  1. **Generate the new key** per §3 Step 1.
  2. **Push the new value directly as `TOTP_ENCRYPTION_KEY`** (no secondary) via [`secret-rotation.md`](./secret-rotation.md) §2 and hard-reset PM2.
  3. **Inform users.** The next sign-in for every TOTP-enrolled user will fail decrypt. Users with recovery codes enter one on the 2FA page (`/auth/2fa`). Users with another enrolled factor (security key, push, email code) can use that.
  4. **Reset 2FA for users who are stuck** via the admin force-disable action on `/admin/users/<userId>` (method-agnostic). They re-enroll on next sign-in.
  5. **Update your password manager and rotation log** (reason `compromise`, plus the force-disable count).
  6. **Write an incident note.**

---

## 8. Footgun reference

These are the rotation-specific footguns. The universal ones (don't paste values into chat, don't `pm2 reload`, etc.) are in [`secret-rotation.md`](./secret-rotation.md) §4 and apply here too.

| Footgun                           | Symptom                                                                                                                                                                        | Fix                                                                                                                                                               |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DUAL-KEY-TRANSITION-WINDOW**    | Dropping `TOTP_ENCRYPTION_KEY_SECONDARY` before rows have been re-encrypted. Old-key users hit `TwoFactorDecryptionFailedError`.                                               | Hold the secondary for the full window, or run the bulk re-encrypt first.                                                                                         |
| **KEY-MATERIAL-LOGGING**          | A Sentry breadcrumb, logger line or audit-log row records key bytes or a fragment. Sentry and audit-log retention compound the leak.                                           | NEVER log keys. `usedKey: 'primary' \| 'secondary'` is the only key-related field that's safe in logs/breadcrumbs.                                                |
| **STALE-CACHE**                   | After an env change, the module-level cache in `apps/web/lib/totp-encryption-key.ts` is per-process; with `pm2 reload` instead of delete+start, the new env may not propagate. | Always `pm2 delete client-web && pm2 start ecosystem.config.js && pm2 save` per [`secret-rotation.md`](./secret-rotation.md) §1.3.                                |
| **SECONDARY-TYPO-SILENT-DISABLE** | `TOTP_ENCRYPTION_KEY_SECONDARY` set to a malformed value (trailing newline, wrong byte count); `loadTotpEncryptionKeySecondaryFromEnv` throws on first access.                 | The throw is by design — fail loud. `decodeBase64Key` reports the specific shape failure (length / base64 / weak fixture). Fix the env var and restart PM2 again. |
| **CACHE-INSTABILITY**             | Test code mutates `process.env.TOTP_ENCRYPTION_KEY_SECONDARY` between cases; the module cache doesn't notice.                                                                  | Call `__resetTotpEncryptionKeyCacheForTests()` between cases (exported from `apps/web/lib/totp-encryption-key.ts`).                                               |
| **BUMP-NOT-FORCE**                | Rows encrypted with the old key stay that way until re-encrypted; after Step 7 those users' next sign-in fails.                                                                | Run the bulk re-encrypt, or tell users ahead of time that they may need a recovery code or an admin reset.                                                        |

---

## 9. FAQ

**Q: Why not drive rotation through a per-row `encryption_key_id`?**

A: The `encryption_key_id` column exists (always `'default'`) but is unused. Driving rotation through it would need either a schema change or server-side key-id config that rows reference. The dual-key fallback at decrypt time is simpler — no migration and no config sync. The column stays available if per-row key ids are ever needed.

**Q: Is `decryptWithFallback` just `decrypt` when `secondaryKey` is null?**

A: Yes — that's the steady state. It only catches `DecryptionFailedError` and tries the secondary when the primary fails with an auth-tag mismatch AND a secondary is set. Other errors (wrong key length, malformed blob) propagate immediately.

**Q: What if the GCM auth tag passes with the wrong key by coincidence?**

A: The tag is 128 bits; the collision probability is 1 in 2^128 per attempt. Not a real failure mode.

**Q: Why 30 days?**

A: It covers users who sign in monthly. Shorter forces more recovery flows; longer keeps the old key readable longer than needed. Adjust to your users' sign-in cadence.

**Q: How does this interact with recovery codes?**

A: Independently. Recovery codes are stored as one-way hashes, not AES-GCM encrypted, so the rotation doesn't touch them. They are the escape hatch for users locked out by an early secondary drop.

---

## 10. Test coverage

Unit tests in `packages/shared/src/encryption.test.ts` cover:

- `loadTotpEncryptionKeySecondaryFromEnv` — null on unset/empty/whitespace, a 32-byte Buffer on valid base64, throws on malformed input.
- `decryptWithFallback` — primary-only steady state, primary match with both keys present, secondary fallback on an old blob, both-keys-fail propagates `DecryptionFailedError`, explicit null secondary, non-auth-tag errors skip the fallback.
- Round-trip, tamper, key-mismatch, IV uniqueness and input validation for the base primitives.

`apps/web/app/account/security/2fa/disable/confirm/actions.test.ts` exercises the disable-confirm decrypt site via the `getTotpEncryptionKeyOrThrow` + `getTotpEncryptionKeySecondaryOrNull` mock pair.
