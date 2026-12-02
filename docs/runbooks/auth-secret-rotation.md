# AUTH_SECRET rotation — instant-cutover playbook

> Companion: [`secret-rotation.md`](./secret-rotation.md) (parent runbook; its §1.5 describes the dual-key transition pattern — **this secret does NOT use that pattern**, see §1 below for why).
> Source-of-truth code: `apps/web/auth.ts`, `apps/web/lib/push-challenge-cookie.ts`, `apps/web/lib/trust-device-cookie.ts`, `apps/web/lib/session-update-proof.ts`, `apps/web/lib/mcp/turn-capability.ts`.

This runbook is the **instant-cutover procedure** for rotating `AUTH_SECRET` — the symmetric key that signs every piece of cookie- or HMAC-signed auth state:

1. **Auth.js v5 JWT session cookies** — the session-token cookie carrying the encrypted session payload.
2. **Push 2FA challenge cookies** — `__push_signin_challenge` and `__push_test_challenge`, HMAC-SHA256 over the `{userId, matchNumber, challengeTokenHash, expiresAtMs}` envelope.
3. **Trusted-device cookies** — the 30-day skip-2FA-on-known-device cookie, HMAC-SHA256-signed payload.
4. **Session-update proofs** — a short-lived (60 s) server-side HMAC that authorises session changes such as clearing the 2FA gate.
5. **Chat turn capabilities** — a short-lived (15 min) HMAC the chat loop mints so an agent tool call can act for the user whose turn it serves.

Rotation invalidates ALL of these simultaneously. The user-facing impact is: every active session is signed out at the same instant; any in-flight push 2FA challenge is voided; any trusted-device cookie is rejected on the next request and the user is forced through 2FA again; any in-flight chat turn loses its tool capability. There is NO graceful overlap window — HMAC verification has no plaintext compare path that could fall back to an alternate key.

If `AUTH_SECRET` is **definitively** compromised: rotate immediately per §6 below. The mass-sign-out friction is real but smaller than the leaked-key risk (an attacker can forge session cookies, push challenge responses and trusted-device cookies for the leak window).

---

## 1. Why this is different from TOTP / VAPID rotation

The dual-key transition pattern in [`secret-rotation.md`](./secret-rotation.md) §1.5 does NOT apply to `AUTH_SECRET`. The rationale (**AUTH-SECRET-NO-DUAL-KEY**):

```
AUTH_SECRET signs (not encrypts) outgoing cookies. The verify path on an
incoming cookie checks:
    HMAC-SHA256(payload, AUTH_SECRET) === cookie.signature

There's no plaintext-recovery step where a fallback secret could match a
"failed decrypt with primary" outcome. If the cookie was signed with the
OLD secret and the server now holds only the NEW secret, the HMAC simply
doesn't match — there's nothing to retry against.

Could we try both keys ("primary first, secondary fallback on HMAC
mismatch")? Yes, technically. We don't because:
  - The transition window has no upper bound (sessions can last 30+ days).
  - Each verify path would do 2× HMAC computation in steady state — a
    measurable perf cost on hot paths (every authenticated request).
  - The complexity isn't justified by the threat model: cookie-signed
    state is short-lived (sessions auto-refresh; push challenges TTL=5min;
    trusted-device cookies TTL=30d but users notice the forced re-auth).
```

`AUTH_SECRET` is therefore a **single-cutover** rotation. Users see a forced re-auth at the cutover instant. Schedule it in a low-traffic window (see §3 Step 2).

---

## 2. Pre-flight

Before you touch anything:

1. **Confirm the rotation reason.** Scheduled (see the cadence in [`docs/security-baseline.md`](../security-baseline.md)), on-suspicion (the value reached a shared surface), or compromise (definitive leak — see §6).
2. **Have your rotation log open.** Keep a private, append-only record of rotations (date, secret, reason, who, smoke-test result) outside the repo. You'll add an entry at the end.
3. **Have your password manager open** at the `AUTH_SECRET` entry for this install.
4. **Local temp file.** Create a scratch file outside the repo (for example `~/portal-keys/rotation-YYYYMMDD-auth.txt`).
5. **Pick the cutover window.** AUTH_SECRET rotation invalidates every session at once. Recommended:
   - **Announce 24h in advance** via your normal user-comms channel (email to active users plus the status banner on `/account/security`, §3 Step 2). Body: "We're rotating session keys at HH:MM UTC YYYY-MM-DD. You'll be signed out briefly and need to sign in again. This affects all sessions."
   - **Pick a low-traffic window** for your users (for example early morning on a weekday).
   - **Do NOT rotate during business hours** without a real reason (the compromise path is the exception; see §6).
6. **Confirm no in-flight critical flows.** Check your error tracker (Sentry) for unusual activity in the 30 minutes before cutover. If a GDPR erasure is in progress, defer.
7. **Confirm the Auth.js v5 session strategy.** It is `strategy: 'jwt'` (see `apps/web/auth.ts`). If `strategy: 'database'` were ever wired, the rotation behaviour would change — database sessions survive AUTH_SECRET rotation because the verify path doesn't HMAC the session id. This runbook assumes `jwt`.

---

## 3. Rotation (5 steps)

### Step 1 — Generate the new key

```bash
openssl rand -base64 32
```

The output is the NEW `AUTH_SECRET`. Copy it into your local temp file under the env var name:

```
AUTH_SECRET=<NEW_KEY>
```

> **Don't paste the value into chat or any shared surface.** Standard [`secret-rotation.md`](./secret-rotation.md) §1.1 hygiene.

### Step 2 — Send the 24h advance notice

(Skip this step if the rotation is on-suspicion or compromise and you can't wait 24h — go to §6 instead.)

Send the user-comms email and turn on the status banner. The banner on `/account/security` is controlled by two env vars; set them 24h before cutover using the push pattern in [`secret-rotation.md`](./secret-rotation.md) §2:

```
AUTH_SECRET_ROTATION_BANNER_ENABLED=true
AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT=YYYY-MM-DDTHH:MM:00Z
```

The banner component is `apps/web/app/account/security/_components/auth-secret-rotation-banner.tsx`. The page calls `loadAuthSecretRotationBannerConfig()` (in `apps/web/app/account/security/_lib/auth-secret-rotation-banner-config.ts`) to resolve env state. The helper:

- Returns `null` when `AUTH_SECRET_ROTATION_BANNER_ENABLED` is unset or any value other than the literal string `'true'` (no coercion of `'TRUE'` / `'1'` / `'yes'` — explicit by design).
- Returns `null` when `_CUTOVER_AT` is at or past the current moment (so a forgotten Step 4 doesn't leave a stale "rotating tomorrow" banner up after the rotation lands).
- **Throws** when `ENABLED=true` but `_CUTOVER_AT` is missing or unparseable. The page wraps the helper in a try/catch with a Sentry capture, so a real user request never crashes on operator config error; the operator sees the typo via Sentry on their post-push smoke test.

Smoke-test the banner after pushing the two env vars and hard-restarting PM2 ([`secret-rotation.md`](./secret-rotation.md) §1.3): open `/account/security` in an incognito window signed in as a test user. The banner should render above the "Two-factor authentication" card with the announced cutover time. If you don't see it, check Sentry for an `AuthSecretRotationBannerConfigError` — that's the operator-typo signal.

### Step 3 — Promote NEW to canonical (cutover)

At the announced time, push the new `AUTH_SECRET` to `.env.production` using the surgical-replace step in [`secret-rotation.md`](./secret-rotation.md) §2.3. The remote script needs a `sed` to drop the old line before appending the new one:

```bash
sed -i.preroll '/^AUTH_SECRET=/d' /tmp/env.new
tr -d '\r' < /tmp/portal-update.txt >> /tmp/env.new
```

Hard-reset PM2 per [`secret-rotation.md`](./secret-rotation.md) §2.4. **STALE-CACHE-AT-PM2-RELOAD** — always `pm2 delete && pm2 start && pm2 save`, never `pm2 reload`.

Verify the env var names the new process sees (names only, never values):

```bash
ssh -i ~/.ssh/<deploy-key> <deploy-user>@<your-server-ip> 'bash -s' <<'REMOTE'
NEWPID=$(pm2 pid client-web)
tr '\0' '\n' < /proc/$NEWPID/environ | cut -d= -f1 | sort | grep -E '^AUTH_'
REMOTE
```

Expected output (names only):

```
AUTH_GOOGLE_ID
AUTH_GOOGLE_SECRET
AUTH_SECRET
AUTH_URL
```

(Plus `AUTH_SECRET_ROTATION_BANNER_*` if the banner env vars are set, and no `AUTH_GOOGLE_*` if you don't use Google sign-in.)

### Step 4 — Disable the rotation banner

After cutover lands (PM2 PID changed and the §5 smoke test passes), disable the banner:

```
AUTH_SECRET_ROTATION_BANNER_ENABLED=false
```

Push it the same way and hard-restart PM2. The banner stays in code for the next rotation; only the env flag toggles.

### Step 5 — Update your password manager and rotation log

- `AUTH_SECRET` entry → new value.
- Old key → **delete it**. Once Step 3 lands, no verify path can use the old key; keeping it is just a leak surface.

Add an entry to your rotation log. Sample:

```markdown
## YYYY-MM-DD — `AUTH_SECRET` rotation (instant cutover; mass forced re-auth)

- **Secret(s):** `AUTH_SECRET`
- **Reason:** scheduled / on-suspicion / compromise
- **Performed by:** <name>
- **Shape change:** 44 chars → 44 chars (32-byte base64; unchanged shape)
- **Cutover window:** YYYY-MM-DD HH:MM UTC (announced 24h prior via banner + email)
- **User impact:** N active sessions invalidated; expected forced re-auth wave over the next 24h
- **Smoke test:** §5 fresh sign-in (incognito) + push challenge round-trip + trusted-device re-mint
- **Notes:** no anomalies
```

---

## 4. Rollback

If the §5 smoke test fails, or Sentry shows a sustained spike of sign-in failures within the first 10 minutes after cutover:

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
   (Restore the file's original owner/group too if your server expects a specific one.)
2. **Hard-reset PM2** ([`secret-rotation.md`](./secret-rotation.md) §2.4).
3. **Re-verify with the OLD AUTH_SECRET** — a test user signs in successfully in an incognito window.
4. **Disable the banner** if it's still on.

Users who signed in during the brief cutover → rollback window now hold session cookies signed with the abandoned NEW key; those cookies are dead and they'll be asked to sign in again on the next request. That's an acceptable cost given the rollback avoids worse breakage.

Write an incident note (what failed, symptoms, mitigations) per the incident guidance in [`docs/security-baseline.md`](../security-baseline.md).

---

## 5. Smoke test (post-cutover)

The Step 3 PM2 restart is the load-bearing moment. Verify the user-visible AUTH_SECRET-signed surfaces:

1. **Auth.js session cookie** — open an incognito window → `https://portal.example.com/login` → sign in → confirm you land on `/` with a fresh session. Check the session cookie in devtools (Application tab; it is httpOnly so it won't show in `document.cookie`).
2. **Push 2FA challenge cookie** — if push 2FA is enrolled on the test account, sign out and sign in again → on the 2FA gate choose Push → tap the matching number on the device → sign-in completes. The `__push_signin_challenge` cookie is minted and verified with the new secret.
3. **Trusted-device cookie** — on a browser that had a trusted-device cookie before rotation, sign in → the 2FA gate should NOT be skipped (old cookie rejected). Trust the device again → the next sign-in skips 2FA.
4. **Chat (only if AI is on)** — send a chat message that triggers a tool call; it should complete normally.

If any surface doesn't behave as documented, roll back (§4).

### Beyond the synthetic user

1. **Sentry.** Watch sign-in failures for the hour after cutover. A spike correlated with the cutover timestamp points to a misconfigured AUTH_SECRET.
2. **Audit log.** Compare `auth.signin_success` counts for the hour before vs after. Expect ELEVATED traffic (the forced re-auth wave) but no error-rate spike.
3. **Support inbox.** Spot-check your support address (for example `support@example.com`) for "can't sign in" reports. Some volume is expected; a sustained spike past hour two is a problem.

---

## 6. Compromise path — when you can't wait for the announced window

If `AUTH_SECRET` is **definitively** compromised (committed to a public repo, leaked to a third party, found in attacker-accessible logs), a 24h notice is unacceptable. Do a stop-the-world rotation:

1. **Generate the new key** per §3 Step 1.
2. **Push the new value directly** (skip the 24h announcement) via [`secret-rotation.md`](./secret-rotation.md) §2 and hard-reset PM2.
3. **Every active session terminates** as a natural consequence — every cookie signed with the old secret stops verifying immediately. No additional action needed.
4. **Notify users afterwards.** Body: "We rotated session keys due to a security concern. You've been signed out and need to sign in again. If you didn't expect this, contact support@example.com."
5. **Review the leak window.** Look in the audit log and Sentry for unusual `auth.signin_success` patterns (unfamiliar IPs or user agents, replay-like timing). Open a per-user incident note for anything suspicious.
6. **Update your password manager and rotation log, and write an incident note** (leak surface, timeline, blast radius, mitigations).

You will mass-invalidate every session, every in-flight push challenge and every trusted-device cookie. That's an acceptable cost when the alternative is an attacker holding the key.

---

## 7. Footgun reference

These are the rotation-specific footguns. The universal ones (don't paste values into chat, don't `pm2 reload`, etc.) are in [`secret-rotation.md`](./secret-rotation.md) §4 and apply here too.

| Footgun                                                         | Symptom                                                                                                                                                                                                                           | Fix                                                                                                                                                                                                                      |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **AUTH-SECRET-ROTATION-INVALIDATES-ALL-COOKIE-SIGNED-STATE**    | Operator expects only session cookies to be affected; in reality sessions, push challenges, trusted-device cookies and the short-lived proofs all invalidate at once. User comms underestimate the blast radius.                  | Audit every AUTH_SECRET-signed surface BEFORE rotation (the list at the top of this runbook). Add any new AUTH_SECRET-HMAC'd surface to that list when it lands.                                                         |
| **AUTH-SECRET-NO-DUAL-KEY**                                     | Operator copies the TOTP runbook's `decryptWithFallback` pattern and tries to wire a "verify with primary, fall back to secondary" path. The complexity isn't justified by the threat model and doubles HMAC compute per request. | §1 explains why. Single cutover is the pattern for HMAC-signing secrets.                                                                                                                                                 |
| **STALE-CACHE-AT-PM2-RELOAD**                                   | `pm2 reload ecosystem.config.js --update-env` silently keeps the old AUTH_SECRET in the running process. The smoke test passes against the env file but fails in-process.                                                         | Always `pm2 delete client-web && pm2 start ecosystem.config.js && pm2 save`. See [`secret-rotation.md`](./secret-rotation.md) §1.3.                                                                                      |
| **KEY-MATERIAL-LOGGING**                                        | A Sentry breadcrumb, logger line or audit-log row records AUTH_SECRET bytes or fragments.                                                                                                                                         | NEVER log keys. Audit any new code that reads `process.env.AUTH_SECRET` to make sure it doesn't leak into Sentry tags or breadcrumbs.                                                                                    |
| **NO-COORDINATED-USER-COMMS**                                   | Rotating during business hours without notice; users perceive an outage as everyone gets signed out at once.                                                                                                                      | 24h advance announcement + status banner + low-traffic window. The compromise path is the documented exception (§6).                                                                                                     |
| **AUDIT-MISSED-NEW-AUTH-SECRET-SURFACE**                        | A new AUTH_SECRET-signed surface is added (a new cookie type, a signed email link) and this runbook isn't updated; the §5 smoke test misses it.                                                                                   | Run `git grep AUTH_SECRET` before every rotation and compare against the list at the top of this runbook. Update the runbook if you find a new one.                                                                      |
| **JWT-STRATEGY-VS-DATABASE-STRATEGY-CONFUSION**                 | If the Auth.js strategy ever moves from `jwt` to `database`, AUTH_SECRET rotation no longer invalidates sessions. The operator expects a mass sign-out and is surprised when it doesn't happen.                                   | The strategy is configured in `apps/web/auth.ts`. Check it on every rotation.                                                                                                                                            |
| **TRUSTED-DEVICE-COOKIE-INVALIDATION-FORCES-FRESH-2FA-FOR-ALL** | Users who relied on trusted-device cookies to skip 2FA now face a fresh 2FA challenge on every browser they had trusted. More friction than a session-only rotation.                                                              | Say it in the user comms: "you may need to re-verify 2FA on devices that previously skipped it for 30 days."                                                                                                             |
| **PUSH-CHALLENGE-MID-FLIGHT-VOID**                              | A user is mid-way through a push 2FA round-trip when the cutover lands. Their cookie was signed with the old secret, so their tap fails HMAC verification.                                                                        | The verify route returns 401; the user retries from the sign-in page and gets a new challenge signed with the new secret. One retry is enough — mention it in the user comms ("if you were mid-sign-in, try once more"). |

---

## 8. FAQ

**Q: Why no dual-key transition like TOTP?**

A: HMAC verification has no plaintext compare path. There's no "decrypt with primary, fall back to secondary on failure" — only "compare hash to signature". A "try both keys" path would double the HMAC compute on every request without buying a graceful window (sessions can outlast any reasonable window). See §1.

**Q: Can I rotate AUTH_SECRET without taking the site down?**

A: Yes — the cutover is a single PM2 restart (a couple of seconds of unavailability), but every active user is asked to sign in again within seconds.

**Q: How does this interact with the push 2FA enrollment test?**

A: The `__push_test_challenge` cookie is HMAC-SHA256 over AUTH_SECRET, same as the sign-in challenge cookie. A user mid-enrollment-test when the rotation lands will see the test time out; they can restart enrollment after signing in again.

**Q: Do VAPID or other secrets rotate together with this?**

A: No. Each secret has its own runbook and cadence. AUTH_SECRET rotation does not cascade to other secrets and vice versa.

**Q: Does the rotation invalidate users' enrolled TOTP secrets?**

A: No. TOTP secrets are encrypted with `TOTP_ENCRYPTION_KEY`, not AUTH_SECRET. After AUTH_SECRET rotation the user signs in fresh and their authenticator app still works.

**Q: Why 24h advance notice?**

A: Long enough that the email reaches users whose clients batch delivery, short enough to avoid warning fatigue. Adjust to your organisation's norms.

**Q: Can I send the announcement to active users only?**

A: Yes — users with a sign-in in the past 30 days. Inactive users have no active session to invalidate, and their trusted-device cookies expire on their own.

**Q: Are there any session cookies that survive AUTH_SECRET rotation?**

A: Not with the `jwt` strategy. If the Auth.js config ever moves to `strategy: 'database'`, database sessions would survive. Check `apps/web/auth.ts` before every rotation.

---

## 9. Test coverage

Auth.js v5 session cookie handling is exercised indirectly via every Server Action test that requires a signed-in user. There's no dedicated test for the AUTH_SECRET HMAC sign/verify primitive inside Auth.js — Auth.js owns that.

- Push challenge cookie helper (`apps/web/lib/push-challenge-cookie.ts`): exercised via `apps/web/app/account/security/2fa/push/actions.test.ts`.
- Trusted-device minting (`apps/web/lib/trusted-device-mint.ts`): `apps/web/lib/trusted-device-mint.test.ts`.
- Rotation banner config: `apps/web/app/account/security/_lib/auth-secret-rotation-banner-config.test.ts`.

No end-to-end test exists for the rotation itself — it is a manual operational event, not a code path. The §5 smoke test is the verification.
