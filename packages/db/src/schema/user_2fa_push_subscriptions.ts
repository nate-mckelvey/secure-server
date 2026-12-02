/**
 * packages/db/src/schema/user_2fa_push_subscriptions.ts
 *
 * Path-AH-push-notification-2fa / S105 — Web Push subscription registry for
 * the user-facing browser-push 2FA surface. FOURTH member of the S98 2FA
 * enrollment class (TOTP S98 + WebAuthn S102 + Trusted-device S103 + Push
 * S105) — promotes the class abstraction from "rule-of-three CONFIRMED at
 * S103" to "PRODUCTION-CANONICAL at N=4".
 *
 * Multi-subscription per user (clones the WebAuthn spec model — one user
 * can enroll multiple browser/device pairs: Chrome on desktop + Safari on
 * iPhone + Firefox on Android + 2 backups). Per-user cap enforced at the
 * action layer via MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER from
 * @client/shared/push (S105 = 5). NO unique constraint on user_id alone —
 * that would preclude multi-device.
 *
 * Storage shape (load-bearing per S105 codification):
 *   endpoint       VARCHAR(2048) UNIQUE — the push provider URL returned by
 *                                          pushManager.subscribe() per RFC
 *                                          8030. Stored VERBATIM (never URL-
 *                                          decoded / re-encoded — codified
 *                                          PUSH_ENDPOINT_FORMAT FOOTGUN).
 *                                          UNIQUE constraint applies to the
 *                                          verbatim form via a 768-char
 *                                          prefix index (see Index strategy
 *                                          below for the InnoDB key-length
 *                                          rationale); the application-side
 *                                          findByEndpoint SELECT carries the
 *                                          full endpoint in its WHERE clause
 *                                          so de-dupe is exact, not prefix-
 *                                          based. This dedupes by device-
 *                                          browser pair (not user) per
 *                                          SUBSCRIPTION_DEDUPE FOOTGUN.
 *   p256dh_key     BLOB              NOT NULL — ECDH P-256 uncompressed public
 *                                                key (65 bytes). Used by the
 *                                                push provider to encrypt the
 *                                                payload per RFC 8291.
 *   auth_key       BLOB              NOT NULL — 16-byte shared auth secret
 *                                                used in HKDF derivation for
 *                                                AES-128-GCM payload encryption.
 *                                                NEVER persisted plaintext
 *                                                anywhere else; the lib
 *                                                consumes raw bytes.
 *   device_name    VARCHAR(100) NULL — user-supplied label shown in the
 *                                       /account/security push subscriptions
 *                                       list (e.g. "Chrome on MacBook Pro").
 *                                       NULL when not yet labeled (rare).
 *   user_agent     VARCHAR(500) NULL — captured UA string at enrollment,
 *                                       for the auto-derived default device
 *                                       name + audit forensics.
 *   last_used_at   DATETIME(3)   NULL — ratcheted on each successful push
 *                                       round-trip (sign-in verify success).
 *   disabled_at    DATETIME(3)   NULL — soft-delete via per-subscription
 *                                       email-confirm remove (S95 GET-confirm
 *                                       + POST-redeem at N=6 — rule-of-six).
 *                                       ALSO set when the push provider
 *                                       returns 410 Gone (subscription
 *                                       expired); see 410_GONE_SUBSCRIPTION_
 *                                       EXPIRED FOOTGUN.
 *
 * Lifecycle:
 *   - INSERT: enrollment Server Action verifyPushEnrollmentAction after a
 *     successful test-push round-trip. Action layer enforces the per-user
 *     cap BEFORE storing.
 *   - UPDATE last_used_at: every successful sign-in via push.
 *   - UPDATE disabled_at: per-subscription remove via the S95 GET-confirm +
 *     POST-redeem token-bearing flow at /account/security/2fa/push/disable/
 *     [subscriptionId]/confirm. OR on 410 Gone from the push provider.
 *   - DELETE: GDPR cascade (effect #7 added at S105 — 8→9 ACTIVE effects)
 *     + admin force-disable (S105 adminForceDisable2faAction extends from
 *     6-step to 7-step atomic UPDATE that clears ALL push subscriptions).
 *
 * Tenant model:
 *   Tenant-scoped to the user (matches the user_2fa_secrets + user_2fa_
 *   recovery_codes + user_2fa_webauthn_credentials + user_trusted_devices
 *   precedent — see the annotation directly above the mysqlTable
 *   declaration below). NO tenant_id column — user-scoped tables key on
 *   user_id directly. All access through adminScopedQuery.
 *
 * FK contract:
 *   user_id → users(id) ON DELETE CASCADE ON UPDATE CASCADE. Hard-deleting
 *   a user (rare; legal-hold expiry) cascades the push subscriptions —
 *   no orphan rows possible.
 *
 * Index strategy:
 *   - UNIQUE on endpoint(768) prefix for the O(1) findByEndpoint lookup (de-
 *     dupe at enrollment; the same browser-device pair re-enrolling
 *     overwrites the existing row rather than creating a duplicate). PREFIX-
 *     INDEX rationale: `endpoint` is `varchar(2048)` and the table uses
 *     `utf8mb4` (4 bytes per char). A full-column UNIQUE INDEX would require
 *     `2048 * 4 = 8192` bytes per key, exceeding MySQL InnoDB's 3072-byte
 *     limit (ER_TOO_LONG_KEY, errno 1071 — discovered S108 when the S106 +
 *     S107 prod deploys both failed at the migration step). 768 * 4 = 3072
 *     bytes sits exactly at the limit; 768 chars is far more than needed to
 *     distinguish push provider endpoints (FCM / Mozilla / Apple all carry
 *     unique subscription IDs within the first ~200 chars of the URL).
 *     drizzle's `uniqueIndex().on(t.endpoint)` declaration below does NOT
 *     specify the prefix — drizzle's MySQL dialect at 0.33.0 emits the index
 *     declaration verbatim, and the migration SQL hand-rolls the prefix
 *     length. Application-side queries use exact-match WHERE predicates;
 *     drizzle does not enforce index shape at runtime. INDEX-PREFIX-UTF8MB4
 *     FOOTGUN codified S108.
 *   - Composite (user_id, disabled_at) for the "list active per user" query
 *     — both list rendering at /account/security AND the cap check at
 *     enrollment.
 */

import {
  mysqlTable,
  bigint,
  varchar,
  datetime,
  index,
  uniqueIndex,
  customType,
} from 'drizzle-orm/mysql-core';

import { users } from './users';

// drizzle-orm/mysql-core does not export a BLOB helper (blob lives in the
// sqlite-core surface). The S105 user_2fa_push_subscriptions.{p256dh_key,
// auth_key} columns store raw bytes from the browser's PushSubscription
// (p256dh = 65 bytes; auth = 16 bytes). customType maps the raw Buffer
// <-> BLOB roundtrip verbatim — no length declaration needed. Mirrors the
// S102 user_2fa_webauthn_credentials.public_key customType pattern.
const blobColumn = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'blob';
  },
});

/**
 * @TenantScoped user
 */
export const user2faPushSubscriptions = mysqlTable(
  'user_2fa_push_subscriptions',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    // FK to users(id) — ON DELETE CASCADE.
    userId: bigint('user_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),

    // Push provider endpoint URL per RFC 8030. Stored VERBATIM; never URL-
    // decoded or re-encoded (PUSH_ENDPOINT_FORMAT FOOTGUN). Length cap of
    // 2048 covers FCM / Mozilla / Apple endpoints with margin.
    endpoint: varchar('endpoint', { length: 2048 }).notNull(),

    // ECDH P-256 uncompressed public key (65 raw bytes).
    p256dhKey: blobColumn('p256dh_key').notNull(),

    // 16-byte shared auth secret. Used in HKDF derivation for AES-128-GCM
    // payload encryption per RFC 8291. The web-push library consumes raw
    // bytes; never persist base64-encoded variants alongside.
    authKey: blobColumn('auth_key').notNull(),

    // User-supplied device label (or auto-derived from user_agent). NULL
    // before the user names it.
    deviceName: varchar('device_name', { length: 100 }),

    // Captured UA string at enrollment for audit forensics + auto-derived
    // default device name.
    userAgent: varchar('user_agent', { length: 500 }),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),

    // Most-recent successful push round-trip moment. NULL = never used.
    lastUsedAt: datetime('last_used_at', { mode: 'date', fsp: 3 }),

    // S107 — moment the user tapped the matching number on their test-push
    // enrollment round-trip. Informational (NOT load-bearing for sign-in
    // challenges): the UI surfaces a "✅ Confirmed" / "⚠ Untested" badge per
    // row. Pre-S107 rows are grandfathered to confirmed_at = created_at via
    // migration 0033 backfill. NULL = never confirmed (S107+ enrollments
    // where the user skipped the test OR the tap timed out).
    confirmedAt: datetime('confirmed_at', { mode: 'date', fsp: 3 }),

    // NULL = active. Non-NULL = soft-deleted via per-subscription remove
    // OR via 410 Gone from the push provider OR admin force-disable.
    // Historical rows are retained for audit.
    disabledAt: datetime('disabled_at', { mode: 'date', fsp: 3 }),
  },
  (t) => ({
    endpointUniq: uniqueIndex('user_2fa_push_subscriptions_endpoint_uniq').on(t.endpoint),
    userActiveIdx: index('user_2fa_push_subscriptions_user_active_idx').on(t.userId, t.disabledAt),
  })
);

export type User2faPushSubscription = typeof user2faPushSubscriptions.$inferSelect;
export type NewUser2faPushSubscription = typeof user2faPushSubscriptions.$inferInsert;
