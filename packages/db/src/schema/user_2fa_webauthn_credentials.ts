/**
 * packages/db/src/schema/user_2fa_webauthn_credentials.ts
 *
 * Path-AE-webauthn-hardware-key-2fa / S102 — WebAuthn / FIDO2 credential
 * registry for the user-facing hardware-key 2FA surface. Closes carry-91
 * PERMANENTLY. SECOND member of the S98 2FA enrollment class (rule-of-
 * three precursor at N=2).
 *
 * Multi-credential per user (clones the WebAuthn spec model — one user can
 * enroll multiple authenticators: YubiKey + iCloud Keychain + ~3 backups).
 * Per-user cap enforced at the action layer via
 * MAX_ACTIVE_WEBAUTHN_CREDENTIALS_PER_USER from @client/shared/webauthn
 * (Q3 sign-off = 5). NO unique constraint on user_id alone — that would
 * preclude multi-credential.
 *
 * Storage shape (load-bearing security per S102 codification):
 *   `credential_id`  VARCHAR(255) UNIQUE  — base64url-encoded credential
 *     id (the same value the authenticator returns on every assertion;
 *     used as the lookup key in `findWebauthnCredentialByCredentialId`).
 *   `public_key`     BLOB                 — CBOR-encoded public key raw
 *     bytes from @simplewebauthn/server's verifyRegistrationResponse
 *     return value. NEVER base64-encode before storage (S102 codified
 *     PUBLIC-KEY-STORAGE-FORMAT FOOTGUN — the lib expects raw Uint8Array
 *     on the verify-authentication path; round-trip base64 adds an
 *     error-prone hop).
 *   `counter`        BIGINT UNSIGNED      — signature counter. STRICTLY
 *     monotonic per WebAuthn spec; the helper's bumpWebauthnCredentialCounter
 *     uses an atomic UPDATE WHERE counter < newCounter; rollback indicates
 *     a cloned authenticator + the verify path MUST reject + Sentry FATAL.
 *   `transports`     JSON NULL            — array of transport hint strings
 *     ('usb' | 'nfc' | 'ble' | 'internal' | 'hybrid' | 'smart-card' |
 *     'cable'). Returned by the authenticator at registration; passed
 *     verbatim into allowCredentials at sign-in so the browser can pre-
 *     filter the modal experience.
 *   `device_name`    VARCHAR(100) NOT NULL — user-supplied label shown
 *     in the /account/security credentials list (e.g. "YubiKey 5C NFC",
 *     "MacBook Touch ID"). Free-text.
 *   `aaguid`         VARCHAR(36) NULL     — Authenticator Attestation
 *     GUID — identifies the authenticator model. Optional (not all
 *     authenticators report one); informational for support / audit.
 *
 * Lifecycle:
 *   - INSERT: enrollment Server Action verifyWebauthnRegistrationAction
 *     after a successful verifyRegistrationResponse. The action also
 *     enforces the per-user cap BEFORE generating registration options.
 *   - UPDATE counter: every successful sign-in via bumpWebauthnCredentialCounter
 *     (atomic; rejects rollback as cloned-authenticator).
 *   - UPDATE disabled_at: per-credential remove via the S95 GET-confirm +
 *     POST-redeem token-bearing flow at /account/security/2fa/webauthn/
 *     disable/[credentialId]/confirm. SOFT delete — row stays for audit.
 *   - DELETE: GDPR cascade (effect #7 added at S102 — 6→7 ACTIVE effects)
 *     + admin force-disable (S100 adminForceDisable2faAction extends to
 *     a 5-step atomic UPDATE that clears ALL webauthn credentials).
 *
 * Tenant model:
 *   Tenant-scoped to the user (matches the S98 user_2fa_secrets +
 *   user_2fa_recovery_codes precedent — see the annotation directly above
 *   the mysqlTable declaration below). NO tenant_id column — user-scoped
 *   tables key on user_id directly. All access through adminScopedQuery
 *   (the helper layer wraps every SELECT/UPDATE).
 *
 * FK contract:
 *   `user_id` → users(id) ON DELETE CASCADE ON UPDATE CASCADE. Hard-
 *   deleting a user (rare; legal-hold expiry) cascades the webauthn
 *   credentials — no orphan rows possible.
 *
 * Index strategy:
 *   - UNIQUE on `credential_id` for the O(1) findByCredentialId lookup at
 *     sign-in time (the browser hands back the credential_id; we look it
 *     up to load publicKey + counter).
 *   - Composite `(user_id, disabled_at)` for the "list active per user"
 *     query — both list rendering at /account/security AND the cap check
 *     at enrollment.
 */

import {
  mysqlTable,
  bigint,
  varchar,
  datetime,
  index,
  uniqueIndex,
  json,
  customType,
} from 'drizzle-orm/mysql-core';

import { users } from './users';

// drizzle-orm/mysql-core does not export a BLOB helper (blob lives in the
// sqlite-core surface). The S102 user_2fa_webauthn_credentials.public_key
// column stores raw CBOR-encoded public key bytes (~77 bytes for ES256,
// ~300 bytes for RS256; well under BLOB's 64KB cap). customType maps the
// raw Buffer<->BLOB roundtrip verbatim — no length declaration needed.
const blobColumn = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'blob';
  },
});

/**
 * @TenantScoped user
 */
export const user2faWebauthnCredentials = mysqlTable(
  'user_2fa_webauthn_credentials',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    // FK to users(id) — ON DELETE CASCADE.
    userId: bigint('user_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),

    // base64url-encoded credential id (the lib hands these back as
    // Base64URLString; we store the string verbatim).
    credentialId: varchar('credential_id', { length: 255 }).notNull(),

    // CBOR-encoded public key raw bytes (Uint8Array from the lib).
    publicKey: blobColumn('public_key').notNull(),

    // Signature counter; strictly monotonic per WebAuthn spec.
    counter: bigint('counter', { mode: 'number', unsigned: true }).notNull().default(0),

    // Array of AuthenticatorTransportFuture strings. NULL when the
    // authenticator did not report any (rare).
    transports: json('transports'),

    // User-supplied device label, free-text.
    deviceName: varchar('device_name', { length: 100 }).notNull(),

    // Authenticator Attestation GUID. NULL when the authenticator did
    // not report one.
    aaguid: varchar('aaguid', { length: 36 }),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),

    // Most-recent successful authentication moment. NULL = never used.
    lastUsedAt: datetime('last_used_at', { mode: 'date', fsp: 3 }),

    // NULL = active. Non-NULL = soft-deleted via per-credential disable
    // OR admin force-disable. Historical rows are retained for audit.
    disabledAt: datetime('disabled_at', { mode: 'date', fsp: 3 }),
  },
  (t) => ({
    credentialIdUniq: uniqueIndex('user_2fa_webauthn_credentials_credential_id_uniq').on(
      t.credentialId
    ),
    userActiveIdx: index('user_2fa_webauthn_credentials_user_active_idx').on(
      t.userId,
      t.disabledAt
    ),
  })
);

export type User2faWebauthnCredential = typeof user2faWebauthnCredentials.$inferSelect;
export type NewUser2faWebauthnCredential = typeof user2faWebauthnCredentials.$inferInsert;
