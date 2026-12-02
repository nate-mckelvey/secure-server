# VAPID_PRIVATE_KEY rotation — re-enrollment playbook

> Companion: [`secret-rotation.md`](./secret-rotation.md) (parent runbook covering all secrets; §1.5 describes the dual-key transition pattern used by TOTP rotation).
> Source-of-truth code: `packages/shared/src/push.ts`, `apps/web/lib/push-challenge-cookie.ts`, `apps/web/app/account/security/2fa/push/`, `apps/web/public/sw-push.js`.

This runbook is the **re-enrollment-aware procedure** for rotating the VAPID keypair (`VAPID_PUBLIC_KEY` + `VAPID_PRIVATE_KEY`, plus the `NEXT_PUBLIC_VAPID_PUBLIC_KEY` mirror — all rotate together).

**Critical difference vs TOTP rotation:** VAPID rotation **INVALIDATES every existing push subscription**. The public key is baked into each browser's `pushManager.subscribe({applicationServerKey})` call; the push provider (Apple / Google / Mozilla / Microsoft) ties the subscription to that key. Rotating to a new keypair means every device must re-enroll explicitly — there's no decrypt-fallback equivalent for the VAPID identity claim (**VAPID-ROTATION-INVALIDATES-SUBSCRIPTIONS**).

The approach: a phased rotation with a user-side re-enrollment prompt over a 60-day window (longer than TOTP's 30 days because re-enrollment is an explicit user action, not a passive sign-in).

If `VAPID_PRIVATE_KEY` is **definitively** compromised: go to §7. The mass re-enrollment friction is real but smaller than the risk of forged pushes.

---

## 1. Why this is different from TOTP rotation

TOTP encryption is symmetric AES-256-GCM; the encrypted blob is opaque to the user and readable with either key during transition. VAPID is asymmetric Web Push (RFC 8292) — the keypair identifies the application server to the push provider. Each `pushManager.subscribe()` call registers the public key with the provider, and later deliveries to that endpoint can ONLY be authorised by the matching private key.

```
VAPID_PUBLIC_KEY (server)            ← sent in the Authorization header; given to
                                       new enrollments as applicationServerKey
VAPID_PRIVATE_KEY (server)           ← signs the JWT on every send

To send a push to subscription X:
  1. Server signs a JWT with `aud=endpoint-origin` + `sub=VAPID_SUBJECT`
     using VAPID_PRIVATE_KEY.
  2. Server POSTs the payload to subscription X's endpoint with
     `Authorization: vapid t=<JWT>, k=<VAPID_PUBLIC_KEY>`.
  3. Provider verifies: (a) the JWT signature against the public key in the
     header; (b) that public key matches the one registered at subscribe
     time. Mismatch → 403 / push dropped.

→ Rotate the keypair → step 3(b) fails for every existing subscription.
```

There's no "decrypt with the old key, re-encrypt with the new" path here. Subscription endpoints belong to external push providers and cannot be re-keyed.

---

## 2. Pre-flight

Before you touch anything:

1. **Confirm the rotation reason.** Scheduled (annually is reasonable — the re-enrollment friction is too high for a quarterly cadence), on-suspicion, or compromise (§7).
2. **Have your rotation log open** (a private, append-only record kept outside the repo).
3. **Have your password manager open** at the `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `NEXT_PUBLIC_VAPID_PUBLIC_KEY` entries.
4. **Local temp file.** Create a scratch file outside the repo (for example `~/portal-keys/rotation-YYYYMMDD-vapid.txt`).
5. **Active subscription count:**
   ```sql
   SELECT COUNT(*) FROM user_2fa_push_subscriptions WHERE disabled_at IS NULL;
   ```
   This is how many subscriptions will need re-enrollment.
6. **Confirm push 2FA users have another 2FA method.** Anyone whose ONLY factor is push will be stuck during the window:
   ```sql
   SELECT COUNT(*)
     FROM users u
    WHERE u.two_factor_enabled_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM user_2fa_push_subscriptions s
                    WHERE s.user_id = u.id AND s.disabled_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM user_2fa_secrets t
                        WHERE t.user_id = u.id AND t.disabled_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM user_2fa_webauthn_credentials w
                        WHERE w.user_id = u.id AND w.disabled_at IS NULL);
   ```
   If non-zero: **STOP**. Contact those users first and ask them to add an authenticator app or security key (or confirm they still hold recovery codes).

---

## 3. Phased rotation (8 steps)

### Step 1 — Generate the new VAPID keypair

```bash
npx web-push generate-vapid-keys --json
```

Output:

```json
{
  "publicKey": "<NEW_VAPID_PUBLIC_KEY>",
  "privateKey": "<NEW_VAPID_PRIVATE_KEY>"
}
```

Copy BOTH into your local temp file under the rotation-window env var names:

```
VAPID_PUBLIC_KEY_NEW=<NEW_VAPID_PUBLIC_KEY>
VAPID_PRIVATE_KEY_NEW=<NEW_VAPID_PRIVATE_KEY>
```

> **Don't paste the value into chat or any shared surface.** Standard [`secret-rotation.md`](./secret-rotation.md) §1.1 hygiene. VAPID private keys are 32-byte ECDSA P-256 scalars (43–44 chars base64url); they leak just as badly as symmetric keys.

### Step 2 — Stage the NEW keypair as `_NEW`-suffixed env vars

This step makes the server aware of the new key WITHOUT promoting it for sends.

Push to `.env.production` using the file-based push in [`secret-rotation.md`](./secret-rotation.md) §2 (an append):

```bash
tr -d '\r' < /tmp/portal-update.txt >> /tmp/env.new
```

Hard-reset PM2 per §2.4. Check the env var names the new process sees (names only) — expect:

```
VAPID_PRIVATE_KEY
VAPID_PRIVATE_KEY_NEW
VAPID_PUBLIC_KEY
VAPID_PUBLIC_KEY_NEW
```

How the code uses them (`packages/shared/src/push.ts`):

- `getVapidPublicKeyNewOrNull()` / `getVapidPrivateKeyNewOrNull()` read the `_NEW` values.
- `getVapidPublicKeyForNewEnrollments()` returns the `_NEW` public key when set, else the canonical one. The enrollment page (`apps/web/app/account/security/2fa/push/enroll/page.tsx`) uses it, so **new enrollments during the window subscribe against the NEW key** and survive the cutover.
- The send path (`sendPushToSubscription`) keeps using the canonical `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`, so existing subscriptions keep working until cutover.
- Malformed `_NEW` values throw `PushMisconfiguredError` (no silent disable), so a typo surfaces immediately.

`NEXT_PUBLIC_VAPID_PUBLIC_KEY` is no longer read by live code (the enrollment page reads the server-side key). Keep it set as a mirror of `VAPID_PUBLIC_KEY` for consistency; no `_NEW` copy of it is needed.

### Step 3 — Smoke-test the new keypair (server-side only)

Without any user-facing change, check the new key signs a JWT:

```bash
ssh -i ~/.ssh/<deploy-key> <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
set -a; source <app-root>/private_html/.env.production; set +a
cd <app-root>/public_html/packages/shared
node -e '
  const webpush = require("web-push");
  const headers = webpush.getVapidHeaders(
    "https://fcm.googleapis.com",
    process.env.VAPID_SUBJECT,
    process.env.VAPID_PUBLIC_KEY_NEW,
    process.env.VAPID_PRIVATE_KEY_NEW,
    "aes128gcm",
    12 * 60 * 60
  );
  console.log("VAPID JWT minted (length: " + headers.Authorization.length + ")");
'
REMOTE
```

Expected: `VAPID JWT minted (length: ~480)`. If it throws, the new key is malformed; fix and re-push before continuing. (The script runs from `packages/shared` because `web-push` is a dependency of that package.)

### Step 4 — Show the re-enrollment banner to push users

The banner is `apps/web/app/account/security/_components/vapid-rotation-banner.tsx` with config in `apps/web/app/account/security/_lib/vapid-rotation-banner-config.ts`. It renders as a non-dismissible `<aside role="status" aria-live="polite">` on `/account/security`, under the AUTH_SECRET rotation banner (if any) and above the security cards. It tells users push notifications will be reset at the cutover time and that they'll need to re-enable push on each device.

Operator workflow:

1. About 60 days before cutover, push two env vars (file-based push, [`secret-rotation.md`](./secret-rotation.md) §2):
   ```
   VAPID_ROTATION_BANNER_ENABLED=true
   VAPID_ROTATION_BANNER_CUTOVER_AT=YYYY-MM-DDTHH:MM:00Z
   ```
   Hard-reset PM2 ([`secret-rotation.md`](./secret-rotation.md) §1.3). Check the banner renders on `/account/security` while signed in.
2. The banner hides itself at or after the cutover moment, so a forgotten Step 8 doesn't leave it up. Still set `ENABLED=false` in Step 8 so the env stays clean.
3. No silent disable: `VAPID_ROTATION_BANNER_ENABLED=true` without a valid `_CUTOVER_AT` throws `VapidRotationBannerConfigError`; the page catches it and reports it to Sentry at `fatal` level so a typo surfaces without crashing a user request.

Users re-enroll at `/account/security/2fa/push/enroll`. Re-enrolling the same device replaces the old endpoint, and because the page uses `getVapidPublicKeyForNewEnrollments()`, the new subscription is on the NEW key.

### Step 5 — Promote `_NEW` to canonical (cutover)

The load-bearing step: sends switch to the new key, so old-key subscriptions stop receiving pushes.

Edit your local temp file:

```
VAPID_PUBLIC_KEY=<NEW_VAPID_PUBLIC_KEY>
VAPID_PRIVATE_KEY=<NEW_VAPID_PRIVATE_KEY>
NEXT_PUBLIC_VAPID_PUBLIC_KEY=<NEW_VAPID_PUBLIC_KEY>
```

Push it; in the §2.3 remote script, drop the canonical and `_NEW` lines before appending:

```bash
sed -i.preroll '/^VAPID_PUBLIC_KEY=/d; /^VAPID_PRIVATE_KEY=/d; /^NEXT_PUBLIC_VAPID_PUBLIC_KEY=/d; /^VAPID_PUBLIC_KEY_NEW=/d; /^VAPID_PRIVATE_KEY_NEW=/d; /^NEXT_PUBLIC_VAPID_PUBLIC_KEY_NEW=/d' /tmp/env.new
tr -d '\r' < /tmp/portal-update.txt >> /tmp/env.new
```

Hard-reset PM2 per §2.4. Verify the `_NEW` vars are gone and the canonical ones have the expected lengths (compare lengths; never echo values).

### Step 6 — Smoke-test post-cutover

1. Open `/account/security/2fa/push/enroll` in a clean (incognito) browser signed in as a test user.
2. Add push notifications → grant the permission prompt.
3. Confirm a new subscription row:
   ```sql
   SELECT id, endpoint LIKE 'https://%' AS endpoint_present, created_at
     FROM user_2fa_push_subscriptions
    WHERE user_id = <TEST_USER_ID>
    ORDER BY created_at DESC LIMIT 1;
   ```
4. Sign out and in again, choose push on the 2FA page (`/auth/2fa`), tap the matching number on the device — sign-in completes.

If the push never arrives, check Sentry for push-send errors; the JWT may be signed with one key while the endpoint expects the other.

Expected behaviour for subscriptions created before Step 5 (on the old key): the next send gets a provider rejection, `sendPushToSubscription` returns `'subscription_expired'`, and `generatePushChallengeAction` in `apps/web/app/account/security/2fa/push/actions.ts` soft-deletes the stale row.

### Step 7 — Re-enrollment window (60 days)

Each push user either:

- Re-enrolled during the banner period (Step 4) → already on the new key.
- Didn't → their next push challenge fails with `subscription_expired` → the row is soft-deleted → they use another factor (authenticator app, security key, trusted device, recovery code) and can re-add push.
- Has no other factor → caught by pre-flight check 6 and contacted in advance.

Monitor during the window:

```sql
-- Active subscriptions split by whether they were created before the cutover.
-- The pre-rotation cohort should drain toward zero.
SELECT
  CASE
    WHEN created_at < '<ROTATION_TIMESTAMP>' THEN 'pre_rotation'
    ELSE 'post_rotation'
  END AS cohort,
  COUNT(*) AS active_subscriptions
FROM user_2fa_push_subscriptions
WHERE disabled_at IS NULL
GROUP BY cohort;
```

When `pre_rotation` reaches zero (or 60 days pass), go to Step 8.

### Step 8 — Final cleanup

1. **Disable the banner:** `VAPID_ROTATION_BANNER_ENABLED=false`.
2. **Optional hard-delete of dead rows.** Pre-rotation subscriptions are dead from the provider's point of view:
   ```sql
   DELETE FROM user_2fa_push_subscriptions
    WHERE created_at < '<ROTATION_TIMESTAMP>'
      AND disabled_at IS NOT NULL;
   ```
3. **Update your password manager** — new values in, old values deleted.
4. **Add a rotation-log entry.** Sample:

```markdown
## YYYY-MM-DD — VAPID keypair rotation (60-day re-enrollment window)

- **Secret(s):** `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `NEXT_PUBLIC_VAPID_PUBLIC_KEY`
- **Reason:** scheduled / on-suspicion / compromise
- **Performed by:** <name>
- **Active-subscription delta:** N pre-rotation → M post-rotation
- **Smoke test:** Step 3 (JWT mint) + Step 6 (subscribe + challenge round-trip) + cohort-drain monitoring + Step 8 banner off
- **Notes:** users without another 2FA factor were contacted in advance
```

---

## 4. Rollback

If Step 6 fails after cutover:

1. **Revert the env file** from the `${ENV}.bak.${TS}` backup ([`secret-rotation.md`](./secret-rotation.md) §2.3).
2. **Hard-reset PM2** ([`secret-rotation.md`](./secret-rotation.md) §1.3).
3. **Disable the banner** (`VAPID_ROTATION_BANNER_ENABLED=false`) if you're abandoning the rotation.
4. **Re-verify with the OLD keypair** — enrollment and a challenge round-trip work.

Subscriptions created between Step 5 and the rollback are registered against the new key and will now fail. Soft-delete them:

```sql
UPDATE user_2fa_push_subscriptions
   SET disabled_at = NOW()
 WHERE created_at BETWEEN '<STEP_5_TIMESTAMP>' AND '<ROLLBACK_TIMESTAMP>';
```

Then write an incident note.

---

## 5. Cohort-drain monitoring (during Step 7)

Run the Step 7 query weekly. Rough expectations:

| Week  | Pre-cohort remaining     | Typical pattern                                 |
| ----- | ------------------------ | ----------------------------------------------- |
| 1     | < 80% of starting count  | First wave of users who sign in within the week |
| 2     | < 60%                    | Long tail returns                               |
| 3     | < 40%                    | Plateau begins                                  |
| 4     | < 30%                    | Plateau                                         |
| 5–8   | < 20%                    | Mostly inactive users                           |
| 9–end | Whatever residue remains | Cleaned up at Step 8                            |

If after week 1 more than 80% of the pre-cohort is still active, check that the banner renders and that enrollment isn't failing (Sentry).

---

## 6. VAPID rotation does NOT use a dual-key transition

Unlike TOTP rotation (`decryptWithFallback` over `TOTP_ENCRYPTION_KEY` + `TOTP_ENCRYPTION_KEY_SECONDARY`), VAPID has no "try the new key, fall back to the old" path (**VAPID-NO-DUAL-KEY**):

- The public-key match happens at the push **provider**, outside our control.
- The provider ties the subscription to the key at subscribe time; we can't re-key it.
- Signing old endpoints with the old key would need a per-row `vapid_key_id` plus a server-side keypair registry. Possible, but over-engineering compared with "subscriptions expire on rotation, users re-enroll".

If you ever need zero-friction rotation (for example a compliance requirement for frequent VAPID rotation), the right design is a per-subscription key id with key selection on send — not a "try both keys" fallback.

---

## 7. Compromise path — when you can't wait 60 days

If `VAPID_PRIVATE_KEY` is **definitively** compromised (committed to a public repo, leaked, found in attacker-accessible logs), the attacker can send pushes to every existing subscription. Stop-the-world rotation:

1. **Generate the new keypair** per §3 Step 1.
2. **Push the new values directly as the canonical env vars** (no `_NEW` phase) via [`secret-rotation.md`](./secret-rotation.md) §2 and hard-reset PM2.
3. **Soft-delete every active subscription:**
   ```sql
   UPDATE user_2fa_push_subscriptions
      SET disabled_at = NOW()
    WHERE disabled_at IS NULL;
   ```
   Users fall back to their other 2FA factors or recovery codes. Users with no other factor need an admin 2FA reset (force-disable on `/admin/users/<userId>`).
4. **Notify affected users:** "We rotated push notification keys due to a security concern. Re-add push if you'd like to keep using it; meanwhile, sign in with your other 2FA method."
5. **Write an incident note.**

---

## 8. Footgun reference

The universal footguns are in [`secret-rotation.md`](./secret-rotation.md) §4 and apply here too.

| Footgun                                      | Symptom                                                                                                                                                           | Fix                                                                                                                                                                           |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **VAPID-ROTATION-INVALIDATES-SUBSCRIPTIONS** | Treating VAPID rotation like a symmetric-key rotation and expecting existing subscriptions to keep working after the swap.                                        | This whole runbook. The re-enrollment window with the banner is the only pattern that doesn't strand users.                                                                   |
| **PUBLIC-AND-PRIVATE-OUT-OF-SYNC**           | `VAPID_PRIVATE_KEY` rotated but `VAPID_PUBLIC_KEY` (or its `_NEW` copy) not, or vice versa. New enrollments subscribe against a key the server doesn't sign with. | Always rotate the public and private halves together, and keep `NEXT_PUBLIC_VAPID_PUBLIC_KEY` mirroring `VAPID_PUBLIC_KEY`.                                                   |
| **NO-DUAL-KEY-FALLBACK**                     | Copying the TOTP `decryptWithFallback` idea to VAPID ("try the old key on send failure"). Doesn't work: the provider, not the server, does the key match.         | §6. Use a per-subscription key id if zero-friction rotation is ever required; don't half-implement.                                                                           |
| **NO-SECONDARY-2FA-LOCKOUT**                 | Users whose only 2FA factor is push are stuck during the window.                                                                                                  | Pre-flight check 6; contact those users before Step 5.                                                                                                                        |
| **BANNER-FATIGUE**                           | Banner left enabled after the window closes.                                                                                                                      | Step 8 disables it; set a calendar reminder.                                                                                                                                  |
| **KEY-MATERIAL-LOGGING**                     | Sentry, a logger or an audit-log row records `VAPID_PRIVATE_KEY` bytes or fragments.                                                                              | NEVER log keys. Push audit payloads exclude key material; keep it that way in new code.                                                                                       |
| **SUBJECT-MISMATCH**                         | `VAPID_SUBJECT` changes at the same time as the keypair. Some providers (notably Apple) are strict about `sub`.                                                   | `VAPID_SUBJECT` (a `mailto:` contact such as `mailto:support@example.com`) doesn't need to rotate. If you ever change it, treat it as another change that can break delivery. |
| **WEB-PUSH-CLI-OUTPUT-DRIFT**                | `npx web-push generate-vapid-keys` output format differs between versions.                                                                                        | Use `--json` and check the output is `{"publicKey": "...", "privateKey": "..."}` before pushing.                                                                              |

---

## 9. FAQ

**Q: Can I keep the old VAPID_PRIVATE_KEY as a "secondary" and retry with it on send failure?**

A: Technically, but an old subscription's failure is an HTTP 403/410 from the provider, not a local decrypt you can retry. You'd have to tell key-related rejections apart from rate limits and other errors. The banner-driven re-enrollment is simpler.

**Q: What about subscriptions that expire on the provider side anyway?**

A: Independent of rotation. Providers can expire subscriptions at any time (browser reinstall, cleared storage); `sendPushToSubscription` returns `'subscription_expired'` and the row is soft-deleted. Rotation just makes every old subscription expire at once.

**Q: Why 60 days vs TOTP's 30?**

A: TOTP's transition is passive. VAPID's needs the user to act. 60 days gives infrequent users time to see the banner.

**Q: Does VAPID rotation invalidate push-challenge cookies?**

A: No. The push-challenge cookie (`apps/web/lib/push-challenge-cookie.ts`) is HMAC-SHA256 over `AUTH_SECRET`, not VAPID. A user mid-way through a push verify during either rotation needs at most one retry.

**Q: What about iOS Safari?**

A: iOS Safari web push (installed PWAs, iOS 16.4+) uses the same RFC 8292 path and invalidates the same way. The banner and re-enrollment cover it.

**Q: Is there downtime?**

A: Only the couple of seconds of each PM2 delete+start. New push enrollments can't happen during that moment.

---

## 10. Test coverage

- `packages/shared/src/push.test.ts` — the `_NEW` readers and `getVapidPublicKeyForNewEnrollments` (unset / empty / valid / malformed throws / canonical fallback).
- `apps/web/app/account/security/_lib/vapid-rotation-banner-config.test.ts` — the banner env-config helper (disabled / enabled / boundary / past / missing or unparseable cutover).
- `apps/web/app/account/security/_components/vapid-rotation-banner.test.tsx` — the banner render (accessibility attributes, timestamps, copy, not dismissible).

A VAPID rotation needs no code change; it is a purely operational procedure.
