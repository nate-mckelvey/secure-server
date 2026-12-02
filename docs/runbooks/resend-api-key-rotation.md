# RESEND_API_KEY rotation — provider-atomic playbook

> Applies when the portal sends email through Resend (`EMAIL_PROVIDER=resend`). See [`resend-emailing.md`](./resend-emailing.md) for how email is routed.
>
> Companion: [`secret-rotation.md`](./secret-rotation.md) (parent runbook; its dual-key transition pattern does **not** apply here — see §1).
> Code: `packages/shared/src/email/send.ts` (the single `sendEmail` seam) and its callers — the 2FA and account-security confirmation emails under `apps/web/app/account/security/`, password reset, security alerts (`apps/web/lib/security-alerts.ts`), the GDPR-completion email in the worker, and scheduler digests.

`RESEND_API_KEY` authenticates outbound sends to Resend (`api.resend.com`). Rotation is **provider-side atomic**: Resend issues a new key, the app swaps one env var, then you revoke the old key.

If `RESEND_API_KEY` is **definitively** compromised, rotate immediately per §6: an attacker can send arbitrary email from your verified sender domain, which risks your domain's reputation and phishing of your users.

Placeholders below: `<deploy-user>@<your-server-ip>` is your SSH target, `<app-path>` the application directory (env in `<app-path>/private_html/.env.production`).

---

## 1. Why there is no dual-key pattern

```
RESEND_API_KEY authenticates outbound API calls. Resend decides which keys
are valid; the app has no "try primary, fall back to secondary" path.

Resend's behavior:
  - A newly created key does not invalidate older keys; the old key stays
    valid until you delete it.
  - A deleted key stops working immediately.
  - There is no multi-key header.

The app reads RESEND_API_KEY on every send. Cutover is one env-var swap
plus a PM2 restart; the provider-side overlap (old and new both valid
until you revoke the old one) gives you a safe window.
```

There is no user-facing impact at cutover.

---

## 2. Pre-flight

1. **Confirm the reason**: scheduled hygiene, on-suspicion (the value reached a shared surface), or compromise (see §6).
2. **Open your password manager** entry for `RESEND_API_KEY`.
3. **Open the Resend dashboard** → API Keys, in the workspace this portal uses.
4. **Prepare a local temp file outside the repo** for the new value.
5. **Check for in-flight sends.** If a GDPR erasure is running (`/admin/queues`, `gdpr-erasure` queue) or a scheduler digest is about to fire (`/admin/scheduler-crons`), wait for it to finish.
6. **Check the sender domain.** Resend dashboard → Domains: your sending domain should show SPF/DKIM `verified`. DKIM problems don't depend on the API key, but checking first stops you confusing the two.

---

## 3. Rotation (4 steps)

### Step 1 — Create the new key

Resend dashboard → API Keys → **Create API Key**:

- **Name:** date-stamped, e.g. `portal-prod-YYYYMMDD`, so old keys are obviously old.
- **Permission:** match the old key. `sendEmail` only calls the send endpoint, so **Sending access** is enough unless you also use the key elsewhere.
- **Domain:** your sending domain (or all).

Resend shows the key once. Copy it straight into your temp file, and close the reveal before any screenshot:

```
RESEND_API_KEY=<NEW_KEY>
```

The key starts with `re_`.

> **Don't delete the old key yet.** It stays valid until Step 4 confirms the new one works.

### Step 2 — Push the new value

Push to `.env.production` with the surgical-replace pattern in [`secret-rotation.md`](./secret-rotation.md), deleting the old line before appending the new one:

```bash
sed -i.preroll '/^RESEND_API_KEY=/d' /tmp/env.new
tr -d '\r' < /tmp/portal-update.txt >> /tmp/env.new
```

Hard-reset PM2 (`pm2 delete` + `pm2 start ecosystem.config.js` + `pm2 save`; never `pm2 reload`). The web, worker and scheduler processes all send email, so restart all three (`client-web`, `client-worker`, `client-scheduler`).

Confirm the variable reached the process (name only):

```bash
ssh <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
for SVC in client-web client-worker client-scheduler; do
  PID=$(pm2 pid "$SVC")
  echo "$SVC: $(tr '\0' '\n' < /proc/$PID/environ | cut -d= -f1 | grep '^RESEND_API_KEY$')"
done
REMOTE
```

### Step 3 — Smoke test

**Option A — a real transactional email.** With a test account that has a push subscription, open `/account/security`, remove the subscription, and confirm the disable-confirmation email arrives (or shows `delivered` under Resend → Emails).

**Option B — a direct API probe** to a mailbox you control:

```bash
ssh <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
set -a; source <app-path>/private_html/.env.production; set +a
curl -sS -X POST https://api.resend.com/emails \
  -H "Authorization: Bearer $RESEND_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "from": "'"$RESEND_FROM_ADDRESS"'",
    "to": ["support@example.com"],
    "subject": "Rotation smoke test '"$(date +%s)"'",
    "text": "Synthetic post-rotation probe."
  }' -w "\nHTTP %{http_code}\n"
REMOTE
```

Replace `support@example.com` with a mailbox you own. Expected: `HTTP 200 {"id":"..."}`. Failures:

- `401` (invalid key) → the new key didn't deploy or has a typo. Redo Step 2.
- `403` → the key lacks send permission or isn't allowed for that domain.

### Step 4 — Revoke the old key and clean up

1. **Resend dashboard → API Keys → old key → Delete.** Requests using it now fail.
2. **Update the password manager** with the new value; delete the old one.
3. **Shred the temp file** and record the rotation in your change log (date, who, reason, smoke result). Never record the key.

---

## 4. Rollback

If the Step 3 smoke test fails, or Sentry shows a spike of `area=resend.send_failed` within 30 minutes of cutover:

1. **Restore the env file** from the `${ENV}.bak.${TS}` backup the surgical-replace push left.
2. **Hard-reset PM2** (all three processes).
3. **Re-run the Option B probe** with the old key — expect 200.
4. **Don't delete either key** until you understand what went wrong.

---

## 5. Monitoring after cutover

1. **Resend dashboard → Emails**, filtered to the hour after cutover. Sends should show `delivered`. Any failure citing an invalid API key means the new key isn't live everywhere.
2. **Sentry, tag `area=resend.send_failed`.** `send.ts` captures every Resend send failure with this tag (and scrubs `re_` key material from the error body). A spike at the cutover time is the signal.
3. **Caller results.** A missing or empty key returns `{ ok: false, kind: 'misconfigured' }` from `sendEmail` rather than throwing, so the user-facing action still completes; check the caller's logs if an expected email didn't arrive.

---

## 6. Compromise path

If the key is definitively compromised (committed to a public repo, leaked to a third party, found in logs an attacker could read):

1. **Create the new key** (§3 Step 1).
2. **Push it and hard-reset PM2** (§3 Step 2).
3. **Delete the old key immediately**, without waiting for the smoke test. If the new key turns out to be broken, roll forward with another new key.
4. **Audit Resend's send log for the leak window.** Look for recipients who are not in your `users` table, subjects or bodies you don't recognise, and volume spikes.
5. **Notify affected recipients** if unauthorized sends are confirmed. Tell them you rotated keys after a security concern and ask them to report any unexpected email from you in the window to your support address.
6. **Write an incident note**: leak surface, timeline, findings from the send log, notification plan.

---

## 7. Footguns

The universal footguns in [`secret-rotation.md`](./secret-rotation.md) also apply.

| Footgun                           | Symptom                                                                                                        | Fix                                                                                                      |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **Leak audit too narrow**         | The investigation checks only your normal recent sends and misses attacker sends to harvested addresses.       | Pull Resend's full send log for the leak window; anything sent to an address outside `users` is suspect. |
| **Adding a secondary key var**    | Someone copies the TOTP dual-key pattern and adds `RESEND_API_KEY_SECONDARY`. Complexity for no benefit.       | Use the provider-side overlap (§1).                                                                      |
| **`pm2 reload` keeps stale env**  | Probe from the shell works; the app still uses the old key.                                                    | Always `pm2 delete` + `pm2 start ecosystem.config.js` + `pm2 save`.                                      |
| **Partial restart**               | Only `client-web` restarted; worker and scheduler emails fail after the old key is deleted.                    | Restart all three processes.                                                                             |
| **Key material in logs**          | Resend error bodies can echo key prefixes; if that reaches a Sentry tag or audit row it becomes a fingerprint. | Never log Resend responses verbatim. `send.ts` already scrubs; keep it that way in any new code.         |
| **Revoking the old key too soon** | Old key deleted before the new one is proven; rollback is impossible if the new one has a typo.                | Smoke test (Step 3) before revoke (Step 4). Only the compromise path skips this.                         |
| **DKIM drift**                    | Delivery failures from a DNS problem get blamed on the rotation.                                               | Check domain status in pre-flight and again if delivery drops afterwards.                                |
| **Permission mismatch**           | A narrower new key breaks a path that needed broader access.                                                   | Match the old key's permission, or audit every Resend call first.                                        |
| **Shared key across products**    | One key used by several apps; rotating it breaks the others.                                                   | Give each product its own key (ideally its own Resend workspace).                                        |

---

## 8. FAQ

**Do users need notice?** No. A send that fails mid-rotation is logged; the user can repeat the action.

**Is there downtime?** No beyond the PM2 restart.

**What about the GDPR erasure email?** It is sent by the worker at the end of the erasure job. If it fails mid-rotation, the job's outcome is visible on `/admin/queues` and in the audit log; avoid rotating while an erasure is running (pre-flight 5).

**Do I need to change DKIM or SPF?** No. They belong to the sending domain, not the API key.

**SMTP?** The portal uses Resend's HTTP API only. If you ever add Resend SMTP, that is a separate credential.

---

## 9. Test coverage

`packages/shared/src/email/send.test.ts` covers provider selection, misconfiguration and failure handling with a mocked Resend client; every email-sending caller mocks `sendEmail`. Resend's own HTTP path is not tested here. The Step 3 smoke test is the canonical verification.
