# Outbound email — how the portal sends mail

This is the operational reference for **all outbound email**: how a send is
routed, the production invariant, deliverability, and the emergency fallback.
Key rotation has its own runbook:
[`resend-api-key-rotation.md`](./resend-api-key-rotation.md).

A fresh install sends no email until `EMAIL_PROVIDER` and its credentials are
set. Until then, `sendEmail` returns a `misconfigured` result instead of
sending, so email-based features (email OTP, confirmation links, password
reset, security alerts, digests) do not deliver.

---

## (a) Architecture — one switch, every caller

Every outbound email — security alerts, 2FA and account-security confirmation
links, email OTP codes, password reset, the GDPR-completion notice, the
founder cost digest, config-drift and cron-failure alerts — goes through one
function:

```
packages/shared/src/email/send.ts → sendEmail({ to, subject, text|html, ... })
```

No caller knows which provider is in use and none creates a transport itself.
The only `nodemailer.createTransport` and the only Resend `emails.send()` in the
tree are inside `send.ts`.

`sendEmail` chooses the transport at call time from `EMAIL_PROVIDER`:

| `EMAIL_PROVIDER` | Transport                            | Idempotency-Key                  | Rate                 | Use                                      |
| ---------------- | ------------------------------------ | -------------------------------- | -------------------- | ---------------------------------------- |
| `resend`         | Resend SDK                           | **honored** (24h dedup on retry) | provider plan limits | **production**                           |
| `gmail`          | nodemailer + Gmail SMTP App Password | **ignored** (no equivalent)      | ~500/day             | local dev; deliberate emergency fallback |

`sendEmail` **never throws**. It returns a discriminated result:
`{ ok:true, provider, providerMessageId }`,
`{ ok:false, provider, kind:'misconfigured', reason }` or
`{ ok:false, provider, kind:'send-failed', error }`. Callers decide whether a
failure matters (security alerts, for example, report to Sentry and carry on).

Relevant env vars (see `.env.example`): `EMAIL_PROVIDER`, `RESEND_API_KEY`,
`RESEND_FROM_ADDRESS`, `GMAIL_SMTP_USER`, `GMAIL_SMTP_APP_PASSWORD`,
`SECURITY_ALERT_FROM_EMAIL`, `SECURITY_ALERT_TO_EMAIL`, and the optional
`COST_DIGEST_FROM_EMAIL` and `CONFIG_DRIFT_ALERT_EMAIL`.

---

## (b) The production invariant and the fail-loud guard

**Production should run `EMAIL_PROVIDER=resend`.**

Outside production, an unset or invalid `EMAIL_PROVIDER` defaults to `gmail`.
In production that silent default would be dangerous: Gmail ignores the
idempotency key (a worker retry can double-send), is rate-capped, and has a
different sending reputation. So `sendEmail` resolves the provider through
`resolveEmailProviderStrict`:

- In **production** (`NODE_ENV==='production'`), an unset or invalid
  `EMAIL_PROVIDER` returns `{ ok:false, kind:'misconfigured', reason:'EMAIL_PROVIDER unset/invalid in production (refusing silent Gmail fallback)' }`.
  It does not send via Gmail and does not throw.
- An **explicit** `EMAIL_PROVIDER=gmail` in production is honored — that is the
  deliberate fallback in (e), not a silent one.
- Dev, local and test keep the `gmail` default.

`NODE_ENV==='production'` is a reliable signal because `ecosystem.config.js`
hardcodes `NODE_ENV: 'production'` for every PM2 process (`client-web`,
`client-worker`, `client-scheduler`), and that literal wins over the env file.
The worker and scheduler send email too, so a web-only signal would not be
enough.

### On-server pre-flight (values masked)

Before relying on email in production, check the config on the server without
printing any secret:

```bash
ENV=<app-path>/private_html/.env.production
for k in EMAIL_PROVIDER RESEND_API_KEY RESEND_FROM_ADDRESS \
         GMAIL_SMTP_USER GMAIL_SMTP_APP_PASSWORD; do
  if grep -q "^${k}=" "$ENV"; then
    v=$(grep "^${k}=" "$ENV" | head -1 | cut -d= -f2-)
    [ -n "$v" ] && echo "${k}=<set>" || echo "${k}=<present-but-empty>"
  else echo "${k}=<unset>"; fi
done
# Non-secret values are fine to print:
grep '^EMAIL_PROVIDER=' "$ENV"        # expect: EMAIL_PROVIDER=resend
grep '^RESEND_FROM_ADDRESS=' "$ENV"   # expect your verified sender
# NODE_ENV reaches the live processes (set in ecosystem.config.js, not the env file):
for SVC in client-web client-worker client-scheduler; do
  tr '\0' '\n' < /proc/$(pm2 pid "$SVC")/environ | grep -m1 '^NODE_ENV='
done   # expect NODE_ENV=production for all three
```

Expected: `EMAIL_PROVIDER=resend`, `RESEND_API_KEY=<set>`,
`RESEND_FROM_ADDRESS=<your sender>`, `GMAIL_SMTP_*=<unset>` (unless you keep
them for the fallback), `NODE_ENV=production` on all three processes.

---

## (c) Domain and deliverability (Resend dashboard and DNS, not code)

These are dashboard and DNS steps. Do them before sending to real users:

- **Verify your sending domain in Resend** with SPF, DKIM and DMARC records
  published and showing `verified`. Re-check after any DNS change.
- **Sender address:** set `RESEND_FROM_ADDRESS` to an address on the verified
  domain (e.g. `notifications@portal.example.com`). Some categories can use a
  separate sender for reputation isolation: `SECURITY_ALERT_FROM_EMAIL` for
  security alerts and `COST_DIGEST_FROM_EMAIL` for the founder cost digest
  (the `daily-health-rollup` cron, 06:15 ET, emailed to users with
  `role='founder'`; one per day via an idempotency key; skips cleanly when
  email is unconfigured — see
  `packages/scheduler-jobs/src/handlers/founder-cost-digest.ts`).
- **Monitored reply-to:** any email that invites a reply must go to an address
  a person actually reads (e.g. `support@example.com`). Don't send from an
  unmonitored address when replies are expected.

---

## (d) Operations

- **Bounce and complaint monitoring:** the portal does not ingest Resend
  delivery webhooks. Watch bounces and complaints in the Resend dashboard. A
  complaint-rate spike is a reputation problem — investigate before sending
  more.
- **Send failures:** Resend failures are captured in Sentry with the tag
  `area=resend.send_failed`.
- **Key rotation:** see
  [`resend-api-key-rotation.md`](./resend-api-key-rotation.md).

---

## (e) Rollback — switching to Gmail SMTP in an emergency

If Resend is down and email must flow, you can deliberately switch to the Gmail
transport. The fail-loud guard honors this because it is explicit.

**Caveats:**

- `GMAIL_SMTP_USER` and `GMAIL_SMTP_APP_PASSWORD` must be set (a Google
  Workspace or Gmail account with an App Password), or every send returns
  `misconfigured`.
- Gmail **ignores the idempotency key**, so a worker retry after a crash can
  double-send.
- Gmail is **rate-capped (~500/day)** and has a different sending reputation.

**Procedure:**

1. Add or update `GMAIL_SMTP_USER`, `GMAIL_SMTP_APP_PASSWORD` and set
   `EMAIL_PROVIDER=gmail` in `<app-path>/private_html/.env.production`, using
   the file-based push in [`secret-rotation.md`](./secret-rotation.md).
2. Hard-reset PM2 so all three processes re-read the env file
   (`pm2 delete` + `pm2 start ecosystem.config.js` + `pm2 save`).
3. Confirm the live processes picked it up:
   ```bash
   for SVC in client-web client-worker client-scheduler; do
     tr '\0' '\n' < /proc/$(pm2 pid "$SVC")/environ | grep -m1 '^EMAIL_PROVIDER='
   done
   ```

**Revert** by setting `EMAIL_PROVIDER=resend` and hard-resetting PM2 again.

---

## Related

- [`resend-api-key-rotation.md`](./resend-api-key-rotation.md) — rotating
  `RESEND_API_KEY`, compromise path, cutover monitoring.
- [`secret-rotation.md`](./secret-rotation.md) — secret inventory and the
  standard env-push and PM2 restart patterns.
