# `AUTH_GOOGLE_SECRET` rotation — Google-side dual-secret overlap

> Applies when Google sign-in is enabled (`AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET` set). Installs that use only admin-set passwords can skip this.
>
> Companion: [`secret-rotation.md`](./secret-rotation.md) (parent runbook). This secret uses a **provider-managed two-secret overlap** — see §1 for how that differs from the app-side dual-key pattern and from the no-overlap pattern used for Turnstile.
> Code: the Google provider in `apps/web/auth.ts`; env vars `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET`; the OAuth 2.0 Client ID in your Google Cloud project.

`AUTH_GOOGLE_SECRET` is the client secret the portal's Auth.js Google provider uses with Google's token endpoint. A Google OAuth client can hold **two client secrets at once**; both are accepted until you delete one. That makes scheduled rotation safe and invisible to users.

`AUTH_GOOGLE_ID` (the **client ID**) is fixed for the life of the OAuth client and is **not rotatable** (§7). Only the secret rotates.

If `AUTH_GOOGLE_SECRET` is **definitively** compromised, rotate immediately per §6: an attacker holding it can impersonate your portal in the OAuth code exchange for the leak window.

Placeholders below: `<deploy-user>@<your-server-ip>` is your SSH target, `<app-path>` the application directory (env in `<app-path>/private_html/.env.production`), and `portal.example.com` your portal hostname.

---

## 1. Why this pattern

```
AUTH_GOOGLE_SECRET authenticates the portal as a confidential client in
the OAuth 2.0 code exchange (POST to oauth2.googleapis.com/token).
Google keeps the per-client secret list (max 2); the app presents
whichever secret is in its env.

Google's behavior:
  - Each OAuth client supports up to 2 active secrets.
  - Either is accepted while both are listed.
  - You delete the old one explicitly; there is no auto-expiry.

The app reads AUTH_GOOGLE_SECRET from env. Cutover is one env-var swap
plus a PM2 restart; Google holds both secrets during the overlap.
```

Compared with the other patterns:

- **App-side dual-key** (TOTP, VAPID): the app holds primary and secondary and tries both.
- **Provider-managed overlap** (Google OAuth): the provider holds two secrets; the app presents one.
- **Provider no-overlap** (Turnstile): one secret at a time; rotation is instant.

There is no user-facing impact at cutover.

---

## 2. Pre-flight

1. **Confirm the reason**: scheduled hygiene, on-suspicion (the value reached a shared surface), or compromise (§6).
2. **Open your password manager** entry for `AUTH_GOOGLE_SECRET`.
3. **Open Google Cloud Console** → APIs & Services → Credentials, in the project that owns the portal's OAuth client. Confirm the client ID shown matches production's `AUTH_GOOGLE_ID`.
4. **Prepare a local temp file outside the repo** for the new value.
5. **Check the secret count.** The client should list **one** secret. If two are listed, a previous rotation wasn't finished — finish it (delete the unused one) before starting.
6. **Pick a time** when you can come back 24h later to revoke the old secret (§3 Step 5).

---

## 3. Rotation (5 steps)

### Step 1 — Add a second client secret

Cloud Console → Credentials → your OAuth client → Client secrets → **Add secret**.

Google shows the value once. Copy it straight into your temp file and close the reveal before any screenshot:

```
AUTH_GOOGLE_SECRET=<NEW_SECRET>
```

The value starts with `GOCSPX-`.

> **Don't delete the old secret yet.** It stays valid until Step 5.

### Step 2 — Push the new value

Push to `.env.production` with the surgical-replace pattern in [`secret-rotation.md`](./secret-rotation.md):

```bash
sed -i.preroll '/^AUTH_GOOGLE_SECRET=/d' /tmp/env.new
tr -d '\r' < /tmp/portal-update.txt >> /tmp/env.new
```

Hard-reset `client-web` (`pm2 delete client-web` + `pm2 start ecosystem.config.js` + `pm2 save`; never `pm2 reload`).

Confirm the variables reached the process (names only):

```bash
ssh <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
NEWPID=$(pm2 pid client-web)
tr '\0' '\n' < /proc/$NEWPID/environ | cut -d= -f1 | sort | grep '^AUTH_GOOGLE_'
REMOTE
```

Expected:

```
AUTH_GOOGLE_ID
AUTH_GOOGLE_SECRET
```

### Step 3 — Smoke test

1. In a private browser window, open `https://portal.example.com/auth/signin`.
2. Choose "Sign in with Google" and complete the flow with an invited test account.
3. You should land in the portal with a fresh session.

Check `/admin/audit-log` for a new `auth.signin_success` row, and Sentry for sign-in errors in the 10 minutes after cutover.

### Step 4 — Hold the overlap (24h or more)

The new secret is live; the old one is still listed and still valid. If something is wrong that the smoke test missed, rollback (§4) is trivial because Google still accepts the old secret. Wait at least 24 hours so unusual sign-in paths and delayed alerts have time to show up. Longer is fine.

### Step 5 — Delete the old secret and clean up

1. **Cloud Console → your OAuth client → Client secrets → old secret → Delete.** Google stops accepting it immediately.
2. **Update the password manager** with the new value; delete the old one.
3. **Shred the temp file** and record the rotation in your change log (date, who, reason, overlap length, smoke result). Never record the secret.

If you can't do Step 5 on time, set a reminder: an old secret that is never deleted stays valid indefinitely.

---

## 4. Rollback

If the Step 3 smoke test fails, or Sentry shows sign-in failures after cutover:

1. **Restore the env file** from the `${ENV}.bak.${TS}` backup the surgical-replace push left.
2. **Hard-reset `client-web`.**
3. **Re-test Google sign-in** with the old secret — it should work.
4. **Don't delete either secret** while you investigate. Retry the cutover once the cause is fixed.

---

## 5. Monitoring after cutover

1. **Sentry**: sign-in errors should not change at the cutover time.
2. **Cloud Console**: the OAuth client's usage should stay flat.
3. **Audit log**: compare `auth.signin_success` counts for the hour before and after; they should be similar.

---

## 6. Compromise path

If `AUTH_GOOGLE_SECRET` is definitively compromised (committed to a public repo, leaked to a third party, found in logs an attacker could read):

1. **Add the new secret** (§3 Step 1).
2. **Push it and restart** (§3 Step 2).
3. **Delete the old secret immediately**, skipping the 24h overlap. If the new secret turns out to be broken, add another new secret and push that (the client can hold two).
4. **Review Google Cloud audit logs** for the leak window: token exchanges from unexpected locations, repeated failures, unusual user agents.
5. **Review sign-ins** during the leak window (`auth.signin_success` in `/admin/audit-log`) against each user's normal pattern. Revoke suspect sessions (force re-auth from `/admin/users`) and alert the users.
6. **Write an incident note**: leak surface, timeline, findings.

---

## 7. Footguns

The universal footguns in [`secret-rotation.md`](./secret-rotation.md) also apply.

| Footgun                                          | Symptom                                                                                                            | Fix                                                                                                                                          |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **Client ID is immutable**                       | Someone tries to "rotate" `AUTH_GOOGLE_ID`. It is the client's identity; changing it means a new OAuth client.     | To replace the client, create a new one, set **both** `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET`, re-add redirect URIs, and restart.          |
| **ID vs secret confusion**                       | The ID is public (it appears in OAuth redirects); rotating it adds no security and breaks redirects.               | Only `AUTH_GOOGLE_SECRET` is a secret. Treat the ID like Turnstile's site key.                                                               |
| **Deleting the old secret too soon**             | Old secret deleted before the new one is proven; rollback is impossible.                                           | Smoke test (Step 3) and overlap (Step 4) before delete (Step 5). Only the compromise path skips this.                                        |
| **Two-secret limit**                             | Adding a secret fails because two already exist; deleting one in a hurry can remove the one in use.                | Pre-flight 5. Before deleting, confirm which secret production uses.                                                                         |
| **`pm2 reload` keeps stale env**                 | The env file has the new value but the process still uses the old one.                                             | Always `pm2 delete` + `pm2 start ecosystem.config.js` + `pm2 save`.                                                                          |
| **Response bodies in logs**                      | Google error bodies carry request IDs and client IDs, never the secret — but custom error handlers might log more. | Never log Google responses verbatim. Auth.js's default handling is safe; review any custom wrapper.                                          |
| **Wrong Cloud project**                          | The client isn't found because you're in another project, and someone creates a new client (new ID).               | Pre-flight 3. Bookmark the credentials page for the right project.                                                                           |
| **Consent-screen changes**                       | Publishing or verification buttons clicked mid-rotation change the consent screen's status.                        | Touch only the client-secret section during rotation.                                                                                        |
| **Redirect URI drift mistaken for a bad secret** | Sign-in fails with `redirect_uri_mismatch` and the rotation gets rolled back unnecessarily.                        | `redirect_uri_mismatch` is a redirect-URI config problem; `invalid_client` is a secret problem. Check the client's authorized redirect URIs. |
| **Client shared with another product**           | One OAuth client used by several apps; rotating it affects all of them.                                            | Give each product its own OAuth client.                                                                                                      |

---

## 8. FAQ

**Do users need notice?** No. Both secrets work during the overlap; the only blip is the PM2 restart.

**How does this relate to `AUTH_SECRET`?** Independent. `AUTH_SECRET` signs session cookies ([`auth-secret-rotation.md`](./auth-secret-rotation.md)); `AUTH_GOOGLE_SECRET` authenticates to Google. Rotate them separately.

**Other sign-in providers?** The portal wires Google and admin-set passwords only. A new OAuth provider would need its own runbook based on that provider's rotation behavior.

**Can I change the client ID at the same time?** That is a client migration, not a rotation: new redirect URIs, possibly a new consent screen, and users may see a first-time consent prompt. Reserve it for genuine client replacement.

**Why 24 hours?** Long enough for delayed alerts and unusual sign-in paths to show up; short enough that the cleanup isn't forgotten. 24–72h is common practice.

**Does Google expire the old secret?** No. Delete it yourself.

**Is this the same as a service-account key?** No. The portal uses an OAuth client secret only; service-account keys are a separate credential.

---

## 9. Test coverage

Server Action tests mock the signed-in user and never call Google. The Google code exchange is handled inside Auth.js and is not exercised by the test suite. The rotation is a manual operation; §3 Step 3 is the canonical verification.
