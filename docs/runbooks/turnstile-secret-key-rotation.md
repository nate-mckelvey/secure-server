# TURNSTILE_SECRET_KEY rotation — Cloudflare-side playbook

> Companion: [`secret-rotation.md`](./secret-rotation.md) (parent runbook; its dual-key transition pattern does **not** apply here — see §1).
> Code: the `/api/turnstile/verify` route (`apps/web/app/api/turnstile/verify/route.ts`), the widget component (`apps/web/components/Turnstile.tsx`), and the Server Actions that verify a Turnstile token before acting — the account-security and 2FA actions under `apps/web/app/account/security/` (force-reauth request, TOTP enroll/disable/regenerate, email-OTP enable/disable, push, WebAuthn, trusted devices). For the current list run `git grep -l turnstile_verify -- apps/web/app`.

`TURNSTILE_SECRET_KEY` is the Cloudflare Turnstile secret the server uses to call Cloudflare's `siteverify` endpoint after the browser widget returns a token. The new secret is generated in the Cloudflare dashboard, the old one is invalidated by Cloudflare, and the app-side cutover is one env-var swap.

If `TURNSTILE_SECRET_KEY` is **definitively** compromised, rotate immediately (§6). An attacker with the secret can validate forged tokens, bypassing bot protection on every Turnstile-gated action. Rate limits, email confirmation and 2FA remain as second-line defenses.

Leaving Turnstile unset is meant for local development only (see `.env.example`); production should always have both keys set.

Placeholders below: `<deploy-user>@<your-server-ip>` is your SSH target, `<app-path>` the application directory (env in `<app-path>/private_html/.env.production`), and `portal.example.com` your portal hostname.

---

## 1. Why there is no dual-key pattern

```
TURNSTILE_SECRET_KEY authenticates the server's POST to
challenges.cloudflare.com/turnstile/v0/siteverify. Cloudflare decides
which secret is valid; the app has no fallback path.

Assume no overlap: plan as if the old secret stops working the moment the
new one is generated, and keep the gap between rotation and PM2 restart
short. (If your dashboard offers a grace period for the old secret, it
only makes the cutover easier.)

The SITE key (NEXT_PUBLIC_TURNSTILE_SITE_KEY) is PUBLIC by design — it is
in the client bundle. Changing it means using a different widget, not
swapping a value. Rotating the secret leaves the site key alone.
```

User-facing impact: a form submitted during the gap fails bot verification; the user retries and succeeds.

---

## 2. Pre-flight

1. **Confirm the reason**: scheduled hygiene, on-suspicion (the value reached a shared surface), or compromise (§6).
2. **Open your password manager** entry for `TURNSTILE_SECRET_KEY`.
3. **Open the Cloudflare dashboard** → Turnstile → your portal's widget. Confirm its site key matches the `NEXT_PUBLIC_TURNSTILE_SITE_KEY` in production; if not, you are looking at the wrong widget.
4. **Prepare a local temp file outside the repo** for the new value.
5. **Have the push command ready** (§3 Step 2) before you click rotate, so the gap stays under a minute.
6. **Pick a low-traffic window.** Users only have to retry a form, but fewer users means less noise.

---

## 3. Rotation (5 steps)

### Step 1 — Rotate the secret in Cloudflare

Cloudflare dashboard → Turnstile → your widget → **Settings** → Secret key → **Rotate**.

Copy the new secret straight into your temp file, and close the reveal before any screenshot:

```
TURNSTILE_SECRET_KEY=<NEW_KEY>
```

From now on, `siteverify` calls with the old secret may return `invalid-input-secret`.

### Step 2 — Push the new value immediately

Push to `.env.production` with the surgical-replace pattern in [`secret-rotation.md`](./secret-rotation.md):

```bash
sed -i.preroll '/^TURNSTILE_SECRET_KEY=/d' /tmp/env.new
tr -d '\r' < /tmp/portal-update.txt >> /tmp/env.new
```

Hard-reset `client-web` (`pm2 delete client-web` + `pm2 start ecosystem.config.js` + `pm2 save`; never `pm2 reload`). Only the web process verifies Turnstile tokens.

Aim for under 60 seconds from the rotate click to restart. If you can't, postpone the rotation.

### Step 3 — Verify the env reached the process

```bash
ssh <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
NEWPID=$(pm2 pid client-web)
tr '\0' '\n' < /proc/$NEWPID/environ | cut -d= -f1 | sort | grep -E '^(TURNSTILE_|NEXT_PUBLIC_TURNSTILE_)'
REMOTE
```

Expected (names only):

```
NEXT_PUBLIC_TURNSTILE_SITE_KEY
TURNSTILE_SECRET_KEY
```

### Step 4 — Smoke test

**Probe A — siteverify with a fake token:**

```bash
ssh <deploy-user>@<your-server-ip> \
  'bash -c "set -a; source <app-path>/private_html/.env.production; set +a; \
    curl -sS -X POST https://challenges.cloudflare.com/turnstile/v0/siteverify \
      --data-urlencode secret=\$TURNSTILE_SECRET_KEY \
      --data-urlencode response=fake-token-format-check"'
```

Expected: `"error-codes":["invalid-input-response"]` — Cloudflare accepted the secret and rejected only the fake token. `invalid-input-secret` means the new secret is not in the env file; redo Step 2.

**Probe B — a real Turnstile-gated action:** sign in to `https://portal.example.com` as a test user, open `/account/security`, and submit a Turnstile-gated action such as the force-reauth request. Success confirms the full browser → widget → server → `siteverify` round trip.

### Step 5 — Clean up

- Update the password manager with the new value; delete the old one.
- Shred the temp file.
- Record the rotation in your change log (date, who, reason, how long the gap was, smoke results). Never record the secret.

---

## 4. Rollback

The old secret cannot be restored once Cloudflare has invalidated it. If Probe A returns `invalid-input-secret` after you've checked Step 3:

1. **Rotate again** in the Cloudflare dashboard.
2. **Repeat §3 Step 2** with the new value.
3. **Repeat §3 Step 4.**

If verification stays broken for more than a few minutes, tell users that some security settings are temporarily unavailable, and write up the failure in your incident notes.

---

## 5. Monitoring after cutover

1. **Sentry.** Turnstile fetch failures are tagged per surface (`turnstile_verify_fetch`, `push_turnstile_verify_fetch`, `webauthn_turnstile_verify_fetch`, `email_otp_turnstile_verify_fetch`, `trusted_device_turnstile_verify_fetch`). A spike at the cutover time should settle within a couple of minutes.
2. **Cloudflare dashboard → Turnstile → widget analytics.** A brief failure spike at cutover is expected; it should return to baseline within about 5 minutes.

---

## 6. Compromise path

If `TURNSTILE_SECRET_KEY` is definitively compromised (committed to a public repo, leaked to a third party, found in logs an attacker could read), the procedure is the same as §3, done the same day without waiting for a quiet window. Additionally:

1. **Review Cloudflare's Turnstile analytics for the leak window** for unusual verification patterns.
2. **Check the second-line defenses are healthy**: rate limits (is Redis up?), email confirmation (is email sending?), and 2FA. If one of them is also degraded, the combined risk is higher; prioritize fixing it.
3. **Write an incident note**: leak surface, timeline, what you found.

---

## 7. Footguns

The universal footguns in [`secret-rotation.md`](./secret-rotation.md) also apply.

| Footgun                              | Symptom                                                                                                                                    | Fix                                                                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Site key is public, not a secret** | Someone tries to "rotate" `NEXT_PUBLIC_TURNSTILE_SITE_KEY` by changing the env value. It identifies a widget; it is not paired like VAPID. | To change it, create a new widget, set **both** `NEXT_PUBLIC_TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`, and redeploy (the site key is baked in at build time). |
| **No overlap**                       | Gap between rotate and restart breaks every Turnstile-gated action.                                                                        | Keep it under 60s; have the push ready first.                                                                                                                       |
| **`pm2 reload` keeps stale env**     | Probe A passes from the shell but the app still uses the old secret.                                                                       | Always `pm2 delete` + `pm2 start ecosystem.config.js` + `pm2 save`.                                                                                                 |
| **Response bodies in logs**          | Logging full `siteverify` responses could someday leak key material.                                                                       | Log only the `error-codes` array.                                                                                                                                   |
| **Wrong widget**                     | Secret rotated on a different widget from the one whose site key the app uses → every verification fails.                                  | Pre-flight 3: match the site key first.                                                                                                                             |
| **Action mismatch**                  | Each surface checks the `action` value in the response; a widget config change produces action-mismatch errors with a correct secret.      | Not a rotation problem, but easy to confuse with one. Check the widget config if errors persist.                                                                    |
| **Test vs production widget**        | With separate staging and production widgets, pushing the wrong secret breaks the other environment.                                       | Name widgets and password-manager entries clearly per environment.                                                                                                  |
| **Retry fatigue**                    | Users who submit during the gap may fail more than once and give up.                                                                       | Keep the gap short; no user notice is needed unless it runs past ~5 minutes.                                                                                        |

---

## 8. FAQ

**Do users need notice?** No; the impact is one form retry.

**Is there downtime?** Only the `client-web` restart.

**What's the difference between the site key and the secret key?** The site key (`NEXT_PUBLIC_TURNSTILE_SITE_KEY`) is public and rendered by the browser widget. The secret (`TURNSTILE_SECRET_KEY`) is server-only and used for `siteverify`. Both belong to the same widget, but rotating one does not change the other.

**Do I ever rotate the site key?** Almost never — only when abandoning a widget. That is widget creation, not rotation.

**Other Cloudflare credentials (DNS, API tokens)?** Separate lifecycles; not covered here.

**Can I rotate this together with `AUTH_SECRET`?** Don't. Rotate one secret at a time and validate each.

---

## 9. Test coverage

Turnstile-gated Server Action tests mock `fetch` to return `{ success: true, action: '<expected>' }`. Cloudflare's API is not exercised in unit tests. The rotation is a manual operation; §3 Step 4 is the canonical verification.
