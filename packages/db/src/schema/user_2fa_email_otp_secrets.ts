/**
 * packages/db/src/schema/user_2fa_email_otp_secrets.ts
 *
 * Path-AP-email-OTP-2fa-enrollment-class-N5-closure / S112 — Email-OTP code
 * registry for the user-facing email-deliverable OTP 2FA surface. FIFTH
 * member of the S98 2FA enrollment class (TOTP S98 + WebAuthn S102 +
 * Trusted-device S103 + Push S105 + Email-OTP S112) — closes the rule-of-
 * five for the 2FA enrollment class. Class is now PRODUCTION-CANONICAL at
 * N=5; future N>=6 (FIDO2 roaming, SMS) clone this template.
 *
 * Hash-at-rest contract (clones S98 user_2fa_recovery_codes pattern):
 *   The 6-digit numeric OTP plaintext is generated CSPRNG, delivered via
 *   email, and dropped from action-layer memory immediately. `code_hash`
 *   stores SHA-256 hex of the normalized plaintext (6 ASCII digits, no
 *   separators) via `hashEmailOtpCode` from @client/shared/two-factor.
 *   Plaintext NEVER touches the DB / audit_log / Sentry / Resend tags
 *   beyond the email body itself (the user's inbox).
 *
 * TTL contract (S112 Q3 sign-off — 10 minutes):
 *   `expires_at` set at INSERT to `now + 10 minutes`. Verify path checks
 *   `expires_at >= NOW(3) AND consumed_at IS NULL`. Past `expires_at` the
 *   row is uneligible; cleanup-tokens cron (carry-NEW-S112) sweeps
 *   expired-unconsumed rows after 24h and consumed rows after 90d.
 *
 * Multi-row-per-user contract (distinct from user_2fa_secrets):
 *   A user can hold MULTIPLE pending email-OTP rows within the 3/hour rate-
 *   limit window (Q4 sign-off) — each mint-and-send action creates a new
 *   row. NO unique constraint on (user_id, consumed_at IS NULL); the
 *   verify path matches by `code_hash` (UNIQUE-effectively at 64-bit
 *   entropy + per-row salt-equivalence via generation_batch_id). The
 *   (user_id, consumed_at) index supports "list this user's recent
 *   codes" admin queries.
 *
 * Tenant model:
 *   TenantScoped user. NO tenant_id column. Mirrors the 4 prior class
 *   members.
 *
 * FK contract:
 *   `user_id` → users(id) ON DELETE CASCADE ON UPDATE CASCADE. Hard-
 *   deleting a user cascades the OTP rows; GDPR full-erasure also calls
 *   `deleteAllEmailOtpCodesByUserId` as a defense-in-depth (the FK
 *   already handles the cascade; the explicit helper makes the erasure
 *   surface visible in the cascade audit trail).
 *
 * Single-writer / single-redeemer contract:
 *   - INSERT path: enrollment Server Action (`enrollEmailOtpAction`) +
 *     sign-in send-code Server Action (`sendEmailOtpSignInCodeAction`)
 *     — both mint a fresh code via `generateEmailOtpCode` + INSERT a
 *     new row + send email.
 *   - UPDATE (consume) path: enrollment-verify Server Action
 *     (`verifyEmailOtpEnrollmentAction`) + sign-in verify Server Action
 *     (`verifyEmailOtpSignInAction`) — both flip consumed_at via the
 *     atomic UPDATE-then-SELECT pattern (race-safe; concurrent submits
 *     pick a single winner).
 *   - DELETE path: cleanup-tokens cron (carry-NEW-S112; expired-
 *     unconsumed at 24h + consumed at 90d) + GDPR full-erasure cascade
 *     (defense-in-depth on top of the FK cascade).
 *
 * Plaintext leak surface (S95 codification, extended at S112):
 *   The audit_log payload on `user.two_factor.email_otp.code_sent` /
 *   `user.two_factor.email_otp.enrollment_verified` /
 *   `user.two_factor.email_otp.signin_verified` records `secretId` +
 *   `sentToEmail` + `generationBatchId` + `truncatedIp`. NEVER the
 *   plaintext code OR the code_hash (the hash is derivable from the
 *   persisted column; no need to duplicate).
 */

import { mysqlTable, bigint, varchar, char, datetime, index } from 'drizzle-orm/mysql-core';

import { users } from './users';

/**
 * @TenantScoped user
 */
export const user2faEmailOtpSecrets = mysqlTable(
  'user_2fa_email_otp_secrets',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    // FK to users(id) — ON DELETE CASCADE.
    userId: bigint('user_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),

    // SHA-256 hex digest of the normalized 6-digit plaintext (no separators).
    // 64 chars. NOT UNIQUE (multiple pending codes per user are allowed
    // within the 3/hour rate-limit window).
    codeHash: char('code_hash', { length: 64 }).notNull(),

    // Snapshot of users.email at mint-and-send time. Defense-in-depth: if
    // the user changes email between mint and verify, we still know which
    // address actually received the code (audit / forensic).
    sentToEmail: varchar('sent_to_email', { length: 255 }).notNull(),

    // UUID grouping any future multi-step variants together (today: one
    // code per row = one batch per row; reserved for parity with
    // user_2fa_recovery_codes batching).
    generationBatchId: varchar('generation_batch_id', { length: 36 }).notNull(),

    // Code expires at this moment. Verify checks `>= NOW(3)`. Cleanup
    // sweeps unconsumed past 24h after expires_at.
    expiresAt: datetime('expires_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),

    // NULL = pending. Non-NULL = verified-and-consumed; idempotent retry
    // safe (atomic UPDATE-then-SELECT). Cleanup sweeps past 90d.
    consumedAt: datetime('consumed_at', { mode: 'date', fsp: 3 }),

    // CONSUME-time client IP (/16 IPv4 or /48 IPv6 via @client/shared/
    // truncate-client-ip). Forensic trail.
    consumedIp: varchar('consumed_ip', { length: 45 }),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
  },
  (t) => ({
    userIdx: index('user_2fa_email_otp_secrets_user_idx').on(t.userId),
    userActiveIdx: index('user_2fa_email_otp_secrets_user_active_idx').on(t.userId, t.consumedAt),
    expiryIdx: index('user_2fa_email_otp_secrets_expiry_idx').on(t.expiresAt, t.consumedAt),
  })
);

export type User2faEmailOtpSecret = typeof user2faEmailOtpSecrets.$inferSelect;
export type NewUser2faEmailOtpSecret = typeof user2faEmailOtpSecrets.$inferInsert;
