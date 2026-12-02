# Credentials login — passwords, forgot/reset, admin set-password

Email + password sign-in is controlled by one flag, `CREDENTIALS_LOGIN_ENABLED`.
The setup CLI and `.env.example` set it to `1` (the default for a new install),
because the first founder signs in with a password before any Google OAuth
client exists (see `scripts/ops/bootstrap-founder.mjs`). The one flag gates the
Auth.js Credentials provider, the password form on the sign-in page, both reset
pages and both reset Server Actions. There is no second flag.

Passwords are only ever **set by an admin** or **through the reset flow**; there
is no self-serve sign-up with a password.

Code: `apps/web/lib/credentials-auth/` (flag, provider, authorize core,
set-password core), `apps/web/app/auth/forgot-password/`,
`apps/web/app/auth/reset-password/`, `adminSetUserPasswordAction` in
`apps/web/app/admin/users/actions.ts`.

## Surfaces

| Surface            | Route / action                                    | When the flag is off            |
| ------------------ | ------------------------------------------------- | ------------------------------- |
| Sign-in form       | `/auth/signin` (password fields)                  | Google button only              |
| Request page       | `/auth/forgot-password`                           | `notFound()` (404)              |
| Reset page         | `/auth/reset-password?token=`                     | `notFound()` (404)              |
| Request action     | `requestCredentialsPasswordResetAction`           | typed refusal                   |
| Confirm action     | `resetCredentialsPasswordAction`                  | typed refusal                   |
| Admin set-password | `/admin/users/[userId]` → "Set / change password" | still works (stages a password) |

The reset routes sit under the public `/auth` prefix in the middleware.

## Password and lockout policy

- New hashes are bcrypt (cost `BCRYPT_COST` = 10,
  `packages/shared/src/credentials-password.ts`). Sign-in accepts **bcrypt only**:
  any other stored format fails closed
  (`auth.credentials_signin_unsupported_format`) and is never rewritten; the
  user resets the password or an admin sets one.
- Passwords are 8–256 characters with a matching confirmation.
- Failed sign-ins lock the account for `CREDENTIALS_LOGIN_LOCKOUT_MINUTES` (15).
  There is deliberately no admin unlock; a successful reset or admin
  set-password clears the lockout.
- Every deny path (unknown email, deleted user, locked, wrong password,
  unsupported format) costs one bcrypt verify, so response timing doesn't reveal
  which case occurred (pinned in `authorize-core.test.ts`).
- Per-IP sign-in limit: `credentials_signin`, 30/h
  (`packages/shared/src/per-ip-rate-limit.ts`).

## Reset token model

- Table `account_security_tokens`, kind `credentials_password_reset`.
- 256-bit random plaintext, SHA-256 hash at rest; 1-hour expiry; single use.
- Opening the reset link (GET) is **read-only**, so email-client link prefetch
  can't consume the token; the POST redeems it atomically.
- A token of any other kind is treated as an invalid link (the GET collapses it
  without consuming; the POST redeems then rejects).
- After a successful reset, every other outstanding reset token for that user
  is invalidated (`expires_at = now`); rows are kept for forensics.

## Request flow (enumeration-safe)

Every well-formed submission returns the same response ("If an account exists,
we sent a link"). Unknown email, deleted user, rate-limited, token-save failure
and email-send failure are all silent to the visitor and recorded only in
`security_events` / Sentry. The email is sent through `sendEmail`
([`resend-emailing.md`](./resend-emailing.md)), so reset requires a working
email provider.

A user doesn't need an existing password to request a reset: the confirm step
upserts the credential. That means anyone who controls a user's email inbox can
set a password for that account — the standard email-reset trust model. If a
user signs in with Google only and you don't want that, keep their mailbox
secure or disable credentials login.

Rate limits:

- Per IP: `credentials_password_reset_request` 10/h; confirm POST
  `credentials_password_reset_confirm` 10/h.
- Per user: 5 per 24h, keyed by the resolved user id so unknown emails never
  touch Redis.

## Confirm flow

Validate password → atomic token redeem → kind check → bcrypt hash → upsert
`user_credentials` (`hash_scheme='bcrypt'`, lockout cleared) → invalidate other
outstanding reset tokens → bump `users.session_version_bumped_at` (all other
sessions must re-authenticate; the person resetting signs in fresh) → security
event + audit row.

If the credential upsert fails, the action fails (the token is already used; the
user requests a new link). Token-invalidation and session-bump failures are
best-effort (the password is set) and raise
`auth.credentials_password_reset_bookkeeping_failed`.

## Admin set-password

`/admin/users/[userId]` → **Set / change password** (founder only). Uses the same
`upsertUserCredentialBcrypt` writer and the same password policy as reset
(`apps/web/lib/credentials-auth/set-password-core.ts`).

Gates:

- `requireFounder`.
- A founder can't set a **different** founder's password; setting your own is
  allowed (no out-of-band password transmission).
- Type-to-confirm the target's email, to prevent setting the wrong user.
- Per-IP limit `admin_set_password`, 20/h.
- Audit row `admin.user.set_password.completed` with actor, target, whether a
  credential was created, tokens expired and the flag state — **never** the
  password or hash.

Deliberate differences from reset:

- **Works with the flag off.** It only writes the row; sign-in stays Google-only
  until the flag is on.
- **No session bump.** Setting a password is additive and does not end the
  user's other sessions. Use force re-auth on `/admin/users` if you need that.
- **Re-set invalidates reset links.** Outstanding reset tokens for the user are
  invalidated so an old emailed link can't override the new password.

## Enabling and disabling

To enable on an install where it is off, set `CREDENTIALS_LOGIN_ENABLED=1` in
`<app-path>/private_html/.env.production` and hard-reset PM2
(`pm2 delete` + `pm2 start ecosystem.config.js` + `pm2 save`; see
[`secret-rotation.md`](./secret-rotation.md)). Confirm `/proc/<pid>/environ` of
`client-web` carries the flag.

To disable, remove the line and hard-reset again. With the flag off the reset
pages 404, the actions refuse and the provider is not registered. Stored
passwords stay in the database but cannot be used.

Before disabling, make sure every founder can sign in with Google, or nobody
will be able to reach `/admin`.

## Observability

- `audit_log`: `auth.credentials_password_reset.requested` and `.completed`
  (payloads carry user id and token id — never email, password, hash or token
  plaintext; pinned by tests).
- `security_events`: `auth.credentials_password_reset_rate_limited`,
  `_confirm_rate_limited`, `_failure` (reason: not_found / expired /
  already_redeemed / wrong_kind), `_success`, `_persist_failed`,
  `_email_send_failed`, `_bookkeeping_failed`.
- Cleanup: the `cleanup-tokens` worker job deletes redeemed tokens of every kind
  after the retention window (needs Redis — see
  [`redis-url-provisioning.md`](./redis-url-provisioning.md)).

## Support steps

- **User reports no email:** look for `auth.credentials_password_reset.requested`
  in `/admin/audit-log` (token minted and send attempted) and for
  `_email_send_failed` / `_rate_limited` in `/admin/security-events`. An
  undelivered token is harmless; it expires in an hour. Have the user try again
  (5 per 24h), or set a password for them from `/admin/users/[userId]`.
- **User locked out:** the lockout lifts after 15 minutes; a reset or admin
  set-password also clears it.
- **User has a non-bcrypt stored credential:** sign-in fails closed. Reset or
  admin set-password writes a bcrypt hash over it.
- **Suspected reset-token leak:** a successful reset invalidates all outstanding
  tokens for that user. For a wider incident, force re-auth from `/admin/users`.

## Known limits

- **Sign-in does not check the client's lifecycle status.** The credential
  loader gates only on `users.deleted_at`. The portal has no close/suspend
  action (`/admin/company-account` is read-only), so a closed or suspended
  status could only come from a direct database edit, which doesn't soft-delete
  users or end their sessions. Google sign-in behaves the same. To lock someone
  out, soft-delete the user or force re-auth from `/admin/users`.
- **The edge-split guard is a denylist.** `edge-split-guard.test.ts` checks
  `auth.config.ts`'s direct imports for known server-only modules; it is not a
  full transitive check. The edge build is the real backstop.

## Tests

`apps/web/app/auth/credentials-login-arc.capstone.integration.test.ts` drives
the real authorize core and the real forgot/reset actions against a throwaway
database: bcrypt sign-in, wrong-password and non-bcrypt fail-closed, deleted
user, token minting and single use, sibling invalidation, expired / replayed /
wrong-kind tokens, and the flag-off behavior (provider not registered, actions
refuse with no database effect).

## See also

- `packages/db/src/schema/account_security_tokens.ts` — token contract
- `packages/shared/src/credentials-password-reset-tokens.ts` — reset constants
- `packages/shared/src/credentials-password.ts` — bcrypt and lockout policy
