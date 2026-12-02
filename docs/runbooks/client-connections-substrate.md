# Integration-credential vault (`client_connections`)

The portal stores third-party integration credentials (API keys, credential JSON, OAuth tokens) in an encrypted vault: the `client_connections` table. Credentials are encrypted at rest with AES-256-GCM under a dedicated key and decrypted only at call time by the code that needs them. This page explains what is there, how to operate it, and how to add an integration.

Key rotation is covered separately in [`client-connections-encryption-key-rotation.md`](./client-connections-encryption-key-rotation.md).

---

## 1. What ships

| Piece                   | Where                                                                                                                                                    |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Table                   | `client_connections` — `packages/db/src/schema/client_connections.ts`                                                                                    |
| Table helpers           | `packages/db/src/client-connections.ts` (`upsertClientConnection`, `getClientConnection`, `purgeClientConnection`, list helpers)                         |
| Crypto                  | `packages/shared/src/client-connection-crypto.ts` (`encryptClientConnectionToken`, `decryptClientConnectionToken`, `isClientConnectionsVaultConfigured`) |
| Provider registry       | `apps/web/lib/admin/connection-providers.ts`                                                                                                             |
| Admin page              | `/admin/connections` — `apps/web/app/admin/connections/` (page + Server Actions)                                                                         |
| Key-maintenance scripts | `packages/db/reencrypt-client-connections.ts`, `packages/db/verify-client-connections-keyid.ts`                                                          |

The repo declares two **example** providers (`quickbooks`, `ms_graph`), both `oauth` and inactive. No integration is wired out of the box; the vault is the substrate you build on.

---

## 2. The table

One row per `(client_id, provider)` (unique). Notable columns:

- `encrypted_access_token`, `encrypted_refresh_token` — opaque AES-256-GCM base64 blobs. Plaintext is never persisted, logged or echoed.
- `encryption_key_id` — which key generation encrypted the row (currently `cc-dedicated-v1`). Used by decrypt ordering and by key rotation.
- `status` — `pending` | `connected` | `revoked` | `error` | `paused`.
- `token_expires_at`, `scopes_json`, `external_account_id`, `external_property_id`, `external_metadata_json` — provider metadata.
- `last_metrics_json`, `last_synced_at`, `error_message` — optional sync state for an integration to use.

The table is tenant-scoped (`@TenantScoped client`, listed in `packages/db/scoped-tables.json`): `tenant_id` is set to `client_id` on insert, and every query must filter by `clientId` or go through `adminScopedQuery` (an audited bypass for cross-company admin reads). The `bobos/*` ESLint rules enforce this — see [`docs/tenant-isolation.md`](../tenant-isolation.md).

---

## 3. The key

`CLIENT_CONNECTIONS_ENCRYPTION_KEY` (32 bytes, base64) is **separate from `TOTP_ENCRYPTION_KEY`** so a leak of one does not expose the other; a guard test (`packages/shared/src/client-connection-vault-guard.test.ts`) fails CI if the vault code ever references the 2FA key.

- **Unset → the vault is dormant.** `/admin/connections` shows "Token vault: Dormant" and refuses to save credentials. Nothing else in the portal breaks.
- **Set → the vault is live.** It is then the only key that can read stored rows; losing it makes them unrecoverable. Keep a copy in your password manager.
- `CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY` is used only during a rotation window.

`scripts/ops/gen-env-production.mjs` generates the key when it builds `.env.production`. To generate one by hand: `openssl rand -base64 32`. See [`client-connections-encryption-key-rotation.md`](./client-connections-encryption-key-rotation.md) §2 for first provisioning.

---

## 4. The admin page (`/admin/connections`)

Visible to the wide-access roles (founder, admin, builder) via `requireDataStreamAccess`. It shows:

- KPIs: total connections, connected, errored, and whether the vault key is configured.
- The provider registry with each provider's kind and active/dormant state.
- Every stored connection (company account, provider, status, account id, connected / last synced, error).

Actions (both audited; the credential itself never reaches the audit payload — only its byte length):

- **Save credential** (`saveManualConnectionAction`) — for an active `manual` provider: encrypts the pasted credential (max 8 KB) and upserts the row as `connected`. Audit action `admin.client_connection.manual_credential_saved`.
- **Disconnect** (`disconnectConnectionAction`) — clears the tokens and all provider metadata and flips the row to `revoked`. Audit action `admin.client_connection.disconnected`.

The save form only lists providers that are `kind: 'manual'` and `active: true`, so with the shipped example registry it has nothing to offer until you add one.

---

## 5. Adding an integration

1. **Declare the provider** in `apps/web/lib/admin/connection-providers.ts` (`id`, `label`, `kind`, `note`, `active`). This is the only registry a new install has to touch. Use `kind: 'manual'` for an API key or credential JSON pasted by an operator.
2. **Store the credential** on `/admin/connections` once the provider is `active`.
3. **Read it where you need it** (an agent tool handler, a worker job): load the row with `getClientConnection({ clientId, provider })` and decrypt with `decryptClientConnectionToken(row.encryptedAccessToken, process.env, row.encryptionKeyId)`. Decrypt at call time; never cache plaintext, log it, or put it in an audit payload, error message or Sentry breadcrumb.
4. **Record failures** on the row (`status: 'error'`, `error_message`) so the admin page shows them.
5. **OAuth providers** need their own start/callback routes to obtain tokens; none ship in this repo. Store the resulting tokens through `encryptClientConnectionToken` + `upsertClientConnection` the same way.

---

## 6. Operating notes

- **Backups.** Database backups contain only ciphertext; they are useless without the key, and the key is useless without the database. Back them up separately.
- **Moving servers.** Carry `CLIENT_CONNECTIONS_ENCRYPTION_KEY` over exactly, or re-enter each credential after moving.
- **Integrity check.** `packages/db/verify-client-connections-keyid.ts` is a read-only check that every encrypted row carries an acceptable key id; run it before and after any key change.
- **Revoking upstream.** Disconnecting here only deletes the portal's copy. Revoke the credential at the provider too if it may have been exposed.
