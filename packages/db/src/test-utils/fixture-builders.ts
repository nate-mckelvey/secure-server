/**
 * packages/db/src/test-utils/fixture-builders.ts
 *
 * S115 â€” Canonical fixture-builder library for integration tests. Codifies
 * the seed-row shape for the 7 high-frequency tables S114 surfaced as
 * recurring footgun sources (every inline INSERT call site is a chance to
 * drift from the actual schema / helper contract / column-truncation
 * conventions; S114 had to push 2 hotfix cycles for exactly this class of
 * bug).
 *
 * Owned by `packages/db` (NOT apps/web or apps/worker) per S115 Q1
 * sign-off: both apps/web Server Action integration tests AND apps/worker
 * job-processor integration tests need identical seed shapes. Colocating
 * with `setup-integration-test-db.ts` avoids the cross-workspace dep edge
 * S111 explicitly dodged (apps/worker would otherwise import from
 * apps/web/test-utils/, which would not appear in apps/worker's package.json
 * dependencies).
 *
 * What's IN scope here (generic, user-scoped, framework-free):
 *
 *   - Users / founders / generic user state. Already covered by the S111
 *     builders in apps/web/test-utils/server-action-harness.ts; this module
 *     adds the 7 NEW table-scoped builders below.
 *
 *   - The 2FA-class tables (S98 + S102 + S103 + S105 + S112 â€” the 5
 *     enrollment-class members):
 *       1. user_2fa_secrets             â€” insertSyntheticTotpEnrollment
 *       2. user_2fa_recovery_codes      â€” insertSyntheticRecoveryCodes
 *       3. user_2fa_webauthn_credentials â€” insertSyntheticWebauthnCredential
 *       4. user_trusted_devices         â€” insertSyntheticTrustedDevice
 *       5. user_2fa_push_subscriptions  â€” insertSyntheticPushSubscription
 *       6. user_2fa_email_otp_secrets   â€” insertSyntheticEmailOtpSecret
 *
 *   - The S97 user-scoped token-bearing table:
 *       7. account_security_tokens      â€” insertSyntheticAccountSecurityToken
 *
 *   - An audit-log seed helper for tests that need prior history rows:
 *       insertSyntheticAuditLogRow (cleanup + reengage cooldown branches)
 *
 *   - 2 assertion helpers that encode S114 hotfix lessons:
 *       assertNoUnusedRecoveryCodes   â€” codifies the S114 hotfix-5 lesson
 *           that recovery_code-mode disable flips used_at BEFORE the
 *           cascade's WHERE used_at IS NULL filter; the redeemed code
 *           survives. Tests expressed as "no UNUSED rows remain" not
 *           "all originally-unused IDs gone."
 *       assertTruncatedIp             â€” codifies the S114 hotfix-4 lesson
 *           that actions truncate via truncateClientIp(xff). Tests assert
 *           the truncated form, not the raw IP.
 *
 * What's OUT of scope:
 *
 *   - Tenant-scoped builders (clients / prospect_sessions / chat_sessions
 *     etc.) â€” those carry tenant_id sentinel logic that's app-layer concern.
 *     They stay in apps/web/test-utils/server-action-harness.ts.
 *
 *   - BullMQ Job builders â€” see apps/worker/test-utils/bullmq-harness.ts
 *     (S115; ACTIVATED in CI at S117; PROD-ACTIVE at S122 with full
 *     A+B+C+D coverage on all 7 BullMQ orchestrator queues).
 *
 *   - Founder users / signed-in user pre-conditions â€” see the S111 helpers.
 *
 * Patterns encoded here (canonical answers to past footguns):
 *
 *   1. TOTP secret encryption: the TOTP enrollment builder accepts an
 *      optional `encryptionKey: Buffer` (default `Buffer.alloc(32, 0x42)`)
 *      and runs the @client/shared `encrypt()` primitive internally. Test
 *      authors who need to compute valid TOTP codes for verify-path tests
 *      pass `secretBytes: Buffer` and use the same bytes when calling
 *      `computeTotpCode`. Defends against future drift where a test inline-
 *      seeded an unencrypted secret (would fail at the action layer's
 *      decrypt step).
 *
 *   2. Recovery code hash contract: `generateRecoveryCodes()` returns the
 *      FORMATTED form ("XXXX-XXXX-XXXX"). `hashRecoveryCode(s)` requires
 *      the NORMALIZED form (12 base32 chars, no hyphens). The builder
 *      normalizes internally so callers pass plaintext and get back the
 *      stored hash + the plaintext used. Defends against the S114 hotfix-2
 *      drift where 2 test files passed the formatted form to
 *      hashRecoveryCode and got the wrong hash.
 *
 *   3. user_trusted_devices schema reality: the table has NO `created_at`
 *      column (only `trusted_at` + `expires_at` + `last_used_at` +
 *      `disabled_at`). The builder OMITS created_at from the INSERT
 *      statement. Defends against the S114 hotfix-1 drift where 3 test
 *      files included created_at in the INSERT and got ER_BAD_FIELD_ERROR.
 *
 *   4. Truncated-IP assertions: assertTruncatedIp lets tests express intent
 *      via the FULL IP (clearer in the test body) while comparing against
 *      what the action actually stores (the /16 or /48 truncation).
 *      Defends against the S114 hotfix-4 drift where 3 sites asserted the
 *      raw IP but the action calls truncateClientIp() so the stored value
 *      was already truncated.
 *
 *   5. Account-security-tokens lifecycle: the builder generates the token
 *      via `generateAccountSecurityToken()` (which yields { plaintext,
 *      hash }) so the test gets back the plaintext (to submit to the
 *      action) AND the hash (to assert against the DB row). Defends against
 *      future drift where a test inline-generated a token plaintext but
 *      forgot to hash before INSERT.
 *
 *   6. Email-OTP code shape: codes match `EMAIL_OTP_CODE_REGEX` (/^[0-9]{6}$/).
 *      The builder uses Math.random-derived numerics rather than
 *      generateEmailOtpCode() to keep the helper synchronous + deterministic-
 *      shape; callers can override via the `plaintextCode` opt for
 *      reproducibility.
 *
 * Reference cross-links:
 *   - Schemas at packages/db/drizzle/{0027,0028,0029,0030,0031,0032,0034}_*.sql
 *   - Helper contracts at packages/shared/src/{two-factor,crypto,
 *     account-security-tokens,encryption,truncate-client-ip}.ts
 *   - S114 hotfix postmortem at session-114-checkpoint.md Â§"Footguns dodged
 *     + codified"
 */

import {
  encrypt,
  generateAccountSecurityToken,
  generateRecoveryCodes,
  hashEmailOtpCode,
  hashRecoveryCode,
  normalizeRecoveryCode,
  truncateClientIp,
  type AccountSecurityTokenKindShared,
} from '@client/shared';

import type { Connection } from './setup-integration-test-db';

interface InsertResult {
  insertId: number;
}

/**
 * A clearly-synthetic, never-deliverable email domain for the PE cohort
 * seeder below. `.invalid` is the reserved TLD (RFC 6761) that can never
 * resolve, so even an accidental send goes nowhere. Low-entropy by design
 * (Gitleaks-safe).
 */
const PE_TEST_EMAIL_DOMAIN = 'client-pe-test.invalid';

// ---------------------------------------------------------------------------
// 1. user_2fa_secrets â€” TOTP enrollment
// (schema: packages/db/drizzle/0029_user_2fa.sql)
// ---------------------------------------------------------------------------

/**
 * Default 32-byte encryption key used by tests. Distinct bytes per builder
 * call site would be cleaner but tests overwhelmingly want a single
 * deterministic key so `computeTotpCode` can verify against the seeded
 * secret without round-tripping through decryptTotpSecret.
 *
 * The byte value `0x42` is arbitrary but stable; do not change without
 * updating every test that pins to `Buffer.alloc(32, 0x42)`.
 */
export const TEST_TOTP_ENCRYPTION_KEY: Buffer = Buffer.alloc(32, 0x42);

/**
 * Default 20-byte raw TOTP secret used by tests. Pre-encoded to base32 via
 * the builder. Tests that compute TOTP codes pass the same buffer to
 * `computeTotpCode`.
 */
export const TEST_TOTP_SECRET_BYTES: Buffer = Buffer.alloc(20, 0x42);

export interface InsertSyntheticTotpEnrollmentOpts {
  userId: number;
  /** Override encryption key. Defaults to TEST_TOTP_ENCRYPTION_KEY. */
  encryptionKey?: Buffer;
  /**
   * Override the base32 secret. If omitted, the builder encrypts a
   * canonical base32 form of TEST_TOTP_SECRET_BYTES (the 20-byte 0x42
   * buffer) so tests can recompute codes deterministically.
   */
  base32Secret?: string;
  /** Encryption key id. Defaults to 'default' (matches schema default). */
  encryptionKeyId?: string;
  /** Disabled-at timestamp for tests that need a soft-deleted enrollment. */
  disabledAt?: Date | null;
}

export interface InsertSyntheticTotpEnrollmentResult {
  secretId: number;
  base32Secret: string;
  encryptedBlob: string;
}

/**
 * Insert a TOTP enrollment row. Encrypts the supplied base32 secret with
 * the supplied key via @client/shared `encrypt()` so the row is byte-for-
 * byte identical to a production enrollment.
 *
 * Codifies S114 hotfix-2 lesson: never inline-encrypt + INSERT â€” always
 * route through this builder so the encrypt() contract is honored.
 *
 * Callers that need to verify codes via `computeTotpCode(secretBytes)`
 * MUST pass the raw bytes corresponding to `base32Secret`. The convention:
 * use TEST_TOTP_SECRET_BYTES + leave `base32Secret` unset.
 */
export async function insertSyntheticTotpEnrollment(
  conn: Connection,
  opts: InsertSyntheticTotpEnrollmentOpts
): Promise<InsertSyntheticTotpEnrollmentResult> {
  const key = opts.encryptionKey ?? TEST_TOTP_ENCRYPTION_KEY;
  const base32Secret = opts.base32Secret ?? base32EncodeLocal(TEST_TOTP_SECRET_BYTES);
  const { encryptedBlob } = encrypt({ plaintext: base32Secret, key });
  const encryptionKeyId = opts.encryptionKeyId ?? 'default';
  const disabledAt = opts.disabledAt ?? null;

  const [r] = (await conn.execute(
    `INSERT INTO user_2fa_secrets
       (user_id, encrypted_secret, encryption_key_id, enrolled_at, disabled_at, created_at, updated_at)
     VALUES (?, ?, ?, NOW(3), ?, NOW(3), NOW(3))`,
    [opts.userId, encryptedBlob, encryptionKeyId, disabledAt]
  )) as unknown as [InsertResult, unknown];
  return { secretId: r.insertId, base32Secret, encryptedBlob };
}

/**
 * Local base32 encoder for TEST_TOTP_SECRET_BYTES default. We don't want
 * to import from @client/shared/totp because it would create a cycle if
 * tests run in a context where the index barrel re-exports everything.
 * For the default 20-byte 0x42 buffer this produces a stable string.
 */
function base32EncodeLocal(bytes: Buffer): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i < bits.length; i += 5) {
    const chunk = bits.slice(i, i + 5);
    if (chunk.length < 5) {
      out += alphabet[parseInt(chunk.padEnd(5, '0'), 2)]!;
      break;
    }
    out += alphabet[parseInt(chunk, 2)]!;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. user_2fa_recovery_codes â€” recovery codes batch
// (schema: packages/db/drizzle/0029_user_2fa.sql)
// ---------------------------------------------------------------------------

export interface InsertSyntheticRecoveryCodesOpts {
  userId: number;
  /** How many codes to mint. Defaults to 10 (canonical batch). */
  count?: number;
  /** How many of the codes should be pre-marked used_at. Defaults to 0. */
  usedCount?: number;
  /** Override generation batch id. Defaults to a uniquely-timed string. */
  batchId?: string;
  /**
   * Override used_ip for the pre-marked-used codes. Stored as the raw
   * string; production stores the truncateClientIp output.
   */
  usedIp?: string | null;
  /**
   * Override the used_at timestamp for pre-marked-used codes. Defaults to
   * `new Date()`. Pass a past Date to seed historical rows (cleanup-tokens
   * test exercises this for the 365d-retention sweep).
   */
  usedAt?: Date;
}

export interface InsertSyntheticRecoveryCodesResult {
  codeIds: number[];
  plaintexts: string[];
  usedCodeIds: number[];
  unusedCodeIds: number[];
}

/**
 * Insert a batch of recovery codes. Generates plaintexts via
 * `generateRecoveryCodes()` (returns the formatted "XXXX-XXXX-XXXX" form),
 * normalizes via `normalizeRecoveryCode()`, then hashes via
 * `hashRecoveryCode()`. Returns the plaintexts (for tests that submit one
 * as a second-factor) plus the row ids split by used / unused.
 *
 * Codifies S114 hotfix-2 lesson: the normalize step is REQUIRED before
 * hash â€” the formatted form would produce a different hash and break
 * lookup.
 */
export async function insertSyntheticRecoveryCodes(
  conn: Connection,
  opts: InsertSyntheticRecoveryCodesOpts
): Promise<InsertSyntheticRecoveryCodesResult> {
  const count = opts.count ?? 10;
  const usedCount = opts.usedCount ?? 0;
  const batchId =
    opts.batchId ?? `s115-rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const usedIp = opts.usedIp ?? null;

  const plaintexts = generateRecoveryCodes(count);
  const codeIds: number[] = [];
  const usedCodeIds: number[] = [];
  const unusedCodeIds: number[] = [];

  const usedAtBase = opts.usedAt ?? null;

  for (let i = 0; i < plaintexts.length; i++) {
    const normalized = normalizeRecoveryCode(plaintexts[i]!);
    if (!normalized) {
      throw new Error(
        `insertSyntheticRecoveryCodes: generateRecoveryCodes returned an unparseable plaintext at index ${i}`
      );
    }
    const codeHash = hashRecoveryCode(normalized);
    const isUsed = i < usedCount;
    const usedAt = isUsed ? (usedAtBase ?? new Date()) : null;
    const usedIpValue = isUsed ? usedIp : null;
    const [r] = (await conn.execute(
      `INSERT INTO user_2fa_recovery_codes
         (user_id, code_hash, generation_batch_id, issued_at, used_at, used_ip, created_at)
       VALUES (?, ?, ?, NOW(3), ?, ?, NOW(3))`,
      [opts.userId, codeHash, batchId, usedAt, usedIpValue]
    )) as unknown as [InsertResult, unknown];
    codeIds.push(r.insertId);
    if (isUsed) usedCodeIds.push(r.insertId);
    else unusedCodeIds.push(r.insertId);
  }

  return { codeIds, plaintexts, usedCodeIds, unusedCodeIds };
}

/**
 * Single-row variant of `insertSyntheticRecoveryCodes`. Mints a single
 * recovery code with full control over `used_at` (absolute Date) +
 * `used_ip`. Used by cleanup-tokens-style tests that seed individual
 * rows with specific timestamps for retention-sweep coverage.
 */
export interface InsertSyntheticRecoveryCodeOpts {
  userId: number;
  /** Optional override batch id. Defaults to a uniquely-timed string. */
  batchId?: string;
  /** used_at timestamp. Defaults to null (unused). */
  usedAt?: Date | null;
  /** used_ip (already-truncated form). Defaults to null. */
  usedIp?: string | null;
}

export async function insertSyntheticRecoveryCode(
  conn: Connection,
  opts: InsertSyntheticRecoveryCodeOpts
): Promise<{ codeId: number; plaintext: string; codeHash: string }> {
  const plaintext = generateRecoveryCodes(1)[0]!;
  const normalized = normalizeRecoveryCode(plaintext);
  if (!normalized) {
    throw new Error('insertSyntheticRecoveryCode: generateRecoveryCodes returned unparseable form');
  }
  const codeHash = hashRecoveryCode(normalized);
  const batchId =
    opts.batchId ?? `s115-rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const usedAt = opts.usedAt ?? null;
  const usedIp = opts.usedIp ?? null;

  const [r] = (await conn.execute(
    `INSERT INTO user_2fa_recovery_codes
       (user_id, code_hash, generation_batch_id, issued_at, used_at, used_ip, created_at)
     VALUES (?, ?, ?, NOW(3), ?, ?, NOW(3))`,
    [opts.userId, codeHash, batchId, usedAt, usedIp]
  )) as unknown as [InsertResult, unknown];
  return { codeId: r.insertId, plaintext, codeHash };
}

// ---------------------------------------------------------------------------
// 3. user_2fa_webauthn_credentials â€” passkey / hardware-key enrollment
// (schema: packages/db/drizzle/0030_user_2fa_webauthn_credentials.sql)
// ---------------------------------------------------------------------------

export interface InsertSyntheticWebauthnCredentialOpts {
  userId: number;
  /** Override credential_id. Defaults to a uniquely-timed string. */
  credentialId?: string;
  /** Override device_name. Defaults to "Test Webauthn Device". */
  deviceName?: string;
  /** Disabled-at timestamp for soft-deleted credentials. */
  disabledAt?: Date | null;
  /** Override counter. Defaults to 0 (matches schema default). */
  counter?: number;
}

/**
 * Insert a WebAuthn credential row. The schema's `public_key` is BLOB
 * (CBOR-encoded raw bytes per @simplewebauthn/server contract); the
 * builder writes a token Buffer since tests don't exercise the actual
 * crypto-verify path (action-layer mock returns success).
 */
export async function insertSyntheticWebauthnCredential(
  conn: Connection,
  opts: InsertSyntheticWebauthnCredentialOpts
): Promise<{ id: number; credentialId: string }> {
  const credentialId =
    opts.credentialId ?? `webauthn-cred-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const deviceName = opts.deviceName ?? 'Test Webauthn Device';
  const counter = opts.counter ?? 0;
  const disabledAt = opts.disabledAt ?? null;

  const [r] = (await conn.execute(
    `INSERT INTO user_2fa_webauthn_credentials
       (user_id, credential_id, public_key, counter, device_name, created_at, disabled_at)
     VALUES (?, ?, ?, ?, ?, NOW(3), ?)`,
    [
      opts.userId,
      credentialId,
      Buffer.from('test-public-key-bytes'),
      counter,
      deviceName,
      disabledAt,
    ]
  )) as unknown as [InsertResult, unknown];
  return { id: r.insertId, credentialId };
}

// ---------------------------------------------------------------------------
// 4. user_trusted_devices â€” 30-day trust cookie
// (schema: packages/db/drizzle/0031_user_trusted_devices.sql)
//
// IMPORTANT: this table has NO `created_at` column. Schema has only:
//   id, user_id, token_hash, device_name, user_agent_label, truncated_ip,
//   trusted_at, last_used_at, expires_at, disabled_at.
//
// Codifies S114 hotfix-1 lesson: 3 test files inline-INSERTed with
// `created_at` and got ER_BAD_FIELD_ERROR. The builder NEVER references
// the column.
// ---------------------------------------------------------------------------

export interface InsertSyntheticTrustedDeviceOpts {
  userId: number;
  /** Override device_name. Defaults to "Test Trusted Device". */
  deviceName?: string;
  /** Override token_hash. Defaults to a 64-char string of uniquely-timed digits. */
  tokenHash?: string;
  /** Override user_agent_label. Defaults to "Test UA". */
  userAgentLabel?: string;
  /** Override truncated_ip. Defaults to null. */
  truncatedIp?: string | null;
  /** How many days from now expires_at should be. Defaults to 30. */
  expiresInDays?: number;
  /** Disabled-at timestamp for soft-deleted devices. */
  disabledAt?: Date | null;
}

export async function insertSyntheticTrustedDevice(
  conn: Connection,
  opts: InsertSyntheticTrustedDeviceOpts
): Promise<{ id: number; tokenHash: string }> {
  const tokenHash =
    opts.tokenHash ??
    `td-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`.padEnd(64, '0').slice(0, 64);
  const deviceName = opts.deviceName ?? 'Test Trusted Device';
  const userAgentLabel = opts.userAgentLabel ?? 'Test UA';
  const truncatedIp = opts.truncatedIp ?? null;
  const expiresInDays = opts.expiresInDays ?? 30;
  const disabledAt = opts.disabledAt ?? null;

  // NO created_at â€” column does not exist on this table.
  const [r] = (await conn.execute(
    `INSERT INTO user_trusted_devices
       (user_id, token_hash, device_name, user_agent_label, truncated_ip,
        trusted_at, expires_at, disabled_at)
     VALUES (?, ?, ?, ?, ?, NOW(3), DATE_ADD(NOW(3), INTERVAL ? DAY), ?)`,
    [opts.userId, tokenHash, deviceName, userAgentLabel, truncatedIp, expiresInDays, disabledAt]
  )) as unknown as [InsertResult, unknown];
  return { id: r.insertId, tokenHash };
}

// ---------------------------------------------------------------------------
// 5. user_2fa_push_subscriptions â€” Web Push subscription
// (schema: packages/db/drizzle/0032_user_2fa_push_subscriptions.sql)
// ---------------------------------------------------------------------------

export interface InsertSyntheticPushSubscriptionOpts {
  userId: number;
  /** Override endpoint URL. Defaults to a uniquely-timed RFC 8030 URL. */
  endpoint?: string;
  /** Override device_name. Defaults to "Test Device". */
  deviceName?: string;
  /** Override user_agent. Defaults to null. */
  userAgent?: string | null;
  /** Disabled-at timestamp for soft-deleted subscriptions. */
  disabledAt?: Date | null;
}

export async function insertSyntheticPushSubscription(
  conn: Connection,
  opts: InsertSyntheticPushSubscriptionOpts
): Promise<{ id: number; endpoint: string }> {
  const endpoint =
    opts.endpoint ??
    `https://push.example.com/sub/${opts.userId}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;
  const deviceName = opts.deviceName ?? 'Test Device';
  const userAgent = opts.userAgent ?? null;
  const disabledAt = opts.disabledAt ?? null;

  const [r] = (await conn.execute(
    `INSERT INTO user_2fa_push_subscriptions
       (user_id, endpoint, p256dh_key, auth_key, device_name, user_agent, created_at, disabled_at)
     VALUES (?, ?, ?, ?, ?, ?, NOW(3), ?)`,
    [
      opts.userId,
      endpoint,
      Buffer.from('test-p256dh-key-65-bytes-fixture'),
      Buffer.from('test-auth-key-16'),
      deviceName,
      userAgent,
      disabledAt,
    ]
  )) as unknown as [InsertResult, unknown];
  return { id: r.insertId, endpoint };
}

// ---------------------------------------------------------------------------
// 6. user_2fa_email_otp_secrets â€” email-deliverable OTP
// (schema: packages/db/drizzle/0034_user_2fa_email_otp_secrets.sql)
// ---------------------------------------------------------------------------

export interface InsertSyntheticEmailOtpSecretOpts {
  userId: number;
  /** Override sent_to_email. Defaults to a uniquely-timed email. */
  userEmail?: string;
  /**
   * Override the plaintext 6-digit code. Defaults to a random 6-digit
   * string matching EMAIL_OTP_CODE_REGEX. The builder hashes via
   * `hashEmailOtpCode` so the row is byte-for-byte identical to a
   * production mint.
   */
  plaintextCode?: string;
  /** Override generation_batch_id. Defaults to a uniquely-timed string. */
  batchId?: string;
  /** TTL minutes from now for expires_at. Defaults to 10 (S112 canonical). */
  expiresInMinutes?: number;
  /**
   * Override expires_at to an absolute Date. Wins over `expiresInMinutes`
   * when both are supplied. Used by retention-sweep tests (cleanup-tokens)
   * that need rows seeded at specific past timestamps.
   */
  expiresAt?: Date;
  /** Pre-set consumed_at for tests that need a consumed code. */
  consumedAt?: Date | null;
  /** Pre-set consumed_ip (already-truncated form). */
  consumedIp?: string | null;
}

export interface InsertSyntheticEmailOtpSecretResult {
  secretId: number;
  plaintextCode: string;
  codeHash: string;
}

export async function insertSyntheticEmailOtpSecret(
  conn: Connection,
  opts: InsertSyntheticEmailOtpSecretOpts
): Promise<InsertSyntheticEmailOtpSecretResult> {
  const plaintextCode = opts.plaintextCode ?? randomSixDigitString();
  const codeHash = hashEmailOtpCode(plaintextCode);
  const userEmail =
    opts.userEmail ??
    `email-otp-user-${opts.userId}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 6)}@s115.local`;
  const batchId =
    opts.batchId ?? `otp-batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const consumedAt = opts.consumedAt ?? null;
  const consumedIp = opts.consumedIp ?? null;
  const expiresAt =
    opts.expiresAt ?? new Date(Date.now() + (opts.expiresInMinutes ?? 10) * 60 * 1000);

  const [r] = (await conn.execute(
    `INSERT INTO user_2fa_email_otp_secrets
       (user_id, code_hash, sent_to_email, generation_batch_id,
        expires_at, consumed_at, consumed_ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NOW(3))`,
    [opts.userId, codeHash, userEmail, batchId, expiresAt, consumedAt, consumedIp]
  )) as unknown as [InsertResult, unknown];
  return { secretId: r.insertId, plaintextCode, codeHash };
}

function randomSixDigitString(): string {
  return String(Math.floor(100000 + Math.random() * 900000));
}

// ---------------------------------------------------------------------------
// 7. account_security_tokens â€” security-action confirm tokens
// (schema: packages/db/drizzle/0028_account_security_tokens.sql)
// ---------------------------------------------------------------------------

/**
 * Extended kind type. The packages/db schema also accepts the email-OTP-
 * disable kinds added in later migrations; the @client/shared ENUM is
 * authoritative for the user-side surfaces, but the DB column accepts a
 * superset. Test authors can pass an extended kind via the loose-typed
 * `kind` opt (any string the column accepts).
 */
export type AccountSecurityTokenKindExtended = AccountSecurityTokenKindShared | string;

export interface InsertSyntheticAccountSecurityTokenOpts {
  userId: number;
  /**
   * Token kind. Required because every consumer wants explicit control
   * (the per-surface tests gate on specific kinds).
   */
  kind: AccountSecurityTokenKindExtended;
  /** Request source. Defaults to 'self_service' (S97 canonical). */
  requestSource?: string;
  /** TTL hours from now for expires_at. Defaults to 1 (S97 canonical). */
  expiresInHours?: number;
  /**
   * Override expires_at to an absolute Date. Wins over `expiresInHours`
   * when both are supplied. Used by retention-sweep tests (cleanup-tokens)
   * that need rows seeded at specific past timestamps.
   */
  expiresAt?: Date;
  /** Pre-set redeemed_at for tests that exercise the already-redeemed branch. */
  redeemedAt?: Date | null;
  /** Pre-set redeemed_ip (already-truncated form). */
  redeemedIp?: string | null;
  /** Override requested_ip (already-truncated form). */
  requestedIp?: string | null;
}

export interface InsertSyntheticAccountSecurityTokenResult {
  tokenId: number;
  plaintext: string;
  hash: string;
  expiresAt: Date;
}

/**
 * Insert an account_security_tokens row. Generates the plaintext + hash
 * via `generateAccountSecurityToken()` so the row is byte-for-byte
 * identical to a production mint. Returns the plaintext (to submit to the
 * action) + the hash (to assert against the DB row) + the computed
 * expires_at (so tests can assert on it).
 */
export async function insertSyntheticAccountSecurityToken(
  conn: Connection,
  opts: InsertSyntheticAccountSecurityTokenOpts
): Promise<InsertSyntheticAccountSecurityTokenResult> {
  const { plaintext, hash } = generateAccountSecurityToken();
  const expiresAt =
    opts.expiresAt ?? new Date(Date.now() + (opts.expiresInHours ?? 1) * 60 * 60 * 1000);
  const requestSource = opts.requestSource ?? 'self_service';
  const redeemedAt = opts.redeemedAt ?? null;
  const redeemedIp = opts.redeemedIp ?? null;
  const requestedIp = opts.requestedIp ?? null;

  const [r] = (await conn.execute(
    `INSERT INTO account_security_tokens
       (token_hash, user_id, kind, request_source, requested_ip, issued_at,
        expires_at, redeemed_at, redeemed_ip, created_at)
     VALUES (?, ?, ?, ?, ?, NOW(3), ?, ?, ?, NOW(3))`,
    [hash, opts.userId, opts.kind, requestSource, requestedIp, expiresAt, redeemedAt, redeemedIp]
  )) as unknown as [InsertResult, unknown];
  return { tokenId: r.insertId, plaintext, hash, expiresAt };
}

// ---------------------------------------------------------------------------
// 9. audit_log helper â€” generic prior-history seeding
// ---------------------------------------------------------------------------

export interface InsertSyntheticAuditLogRowOpts {
  actionType: string;
  /** Actor user id. Pass null for system-actor rows. */
  actorUserId?: number | null;
  targetType: string;
  targetId: number;
  /** JSON-serializable payload. Defaults to `{}`. */
  payload?: Record<string, unknown>;
  /**
   * `audit_reason` column value. Required by adminScopedQuery bypass writers;
   * nullable in schema. Defaults to null.
   */
  auditReason?: string | null;
  /**
   * Override created_at. Defaults to NOW(3). Pass a past Date to seed
   * historical rows (e.g. for the S101 cooldown-active idempotency path
   * in reengage-prospect tests).
   */
  createdAt?: Date;
}

/**
 * Insert an audit_log row. Useful for tests that depend on prior-history
 * lookups (e.g. the S101 cooldown check in reengage-prospect, which scans
 * for a prior `.send_reengagement_email.ok` row within the 24h window).
 */
export async function insertSyntheticAuditLogRow(
  conn: Connection,
  opts: InsertSyntheticAuditLogRowOpts
): Promise<{ id: number }> {
  const payload = opts.payload ?? {};
  const actorUserId = opts.actorUserId ?? null;
  const auditReason = opts.auditReason ?? null;
  const createdAt = opts.createdAt ?? null;

  if (createdAt) {
    const [r] = (await conn.execute(
      `INSERT INTO audit_log (action_type, actor_user_id, target_type, target_id,
        payload_json, audit_reason, created_at)
       VALUES (?, ?, ?, ?, CAST(? AS JSON), ?, ?)`,
      [
        opts.actionType,
        actorUserId,
        opts.targetType,
        opts.targetId,
        JSON.stringify(payload),
        auditReason,
        createdAt,
      ]
    )) as unknown as [InsertResult, unknown];
    return { id: r.insertId };
  }

  const [r] = (await conn.execute(
    `INSERT INTO audit_log (action_type, actor_user_id, target_type, target_id,
       payload_json, audit_reason, created_at)
     VALUES (?, ?, ?, ?, CAST(? AS JSON), ?, NOW(3))`,
    [
      opts.actionType,
      actorUserId,
      opts.targetType,
      opts.targetId,
      JSON.stringify(payload),
      auditReason,
    ]
  )) as unknown as [InsertResult, unknown];
  return { id: r.insertId };
}

// ---------------------------------------------------------------------------
// Assertion helpers (encode S114 hotfix lessons)
// ---------------------------------------------------------------------------

/**
 * Assert that the user has zero rows in `user_2fa_recovery_codes` with
 * `used_at IS NULL`. Codifies S114 hotfix-5 lesson:
 *
 *   The recovery_code-mode disable flow flips `used_at` on the redeemed
 *   code BEFORE the cascade runs. The cascade's
 *   `deleteUnusedRecoveryCodesByUserId` filters WHERE used_at IS NULL,
 *   so the just-redeemed code SURVIVES the delete (it's no longer
 *   unused). Tests that asserted "all originally-unused IDs are gone"
 *   would fail for the redeemed one.
 *
 *   Correct assertion: "no UNUSED rows remain" â€” what the cascade
 *   actually guarantees.
 *
 * Uses vitest's `expect` from the global registry (vitest exposes
 * `globalThis.expect` in test files). We import dynamically so the helper
 * module remains usable from non-vitest contexts (e.g. seed scripts).
 */
export async function assertNoUnusedRecoveryCodes(conn: Connection, userId: number): Promise<void> {
  const [rows] = (await conn.execute(
    `SELECT COUNT(*) AS n FROM user_2fa_recovery_codes
       WHERE user_id = ? AND used_at IS NULL`,
    [userId]
  )) as [Array<{ n: number }>, unknown];
  const count = Number(rows[0]!.n);
  if (count !== 0) {
    throw new Error(
      `assertNoUnusedRecoveryCodes: expected 0 unused recovery codes for user ${userId}; found ${count}. ` +
        `Cascade did not run, or rows were seeded out-of-order.`
    );
  }
}

/**
 * Assert that `actualStoredIp` equals `truncateClientIp(fullIp)`.
 *
 * Codifies S114 hotfix-4 lesson: actions call `truncateClientIp(xff)` on
 * the inbound header before persisting. Tests that asserted the raw IP
 * would fail because the stored value is already the /16 or /48 form.
 *
 * Using this helper lets tests express intent via the FULL IP (clearer in
 * the test body â€” `expect.assertTruncatedIp(redeemedIp, '198.51.100.42')`)
 * and the helper does the truncation, asserting equality with what the
 * action stored. Throws if mismatched, naming the expected truncated form.
 */
export function assertTruncatedIp(actualStoredIp: string | null, fullIp: string): void {
  const expected = truncateClientIp(fullIp);
  if (actualStoredIp !== expected) {
    throw new Error(
      `assertTruncatedIp: expected stored IP "${expected}" (truncateClientIp("${fullIp}")); ` +
        `got "${actualStoredIp}".`
    );
  }
}

// ---------------------------------------------------------------------------
// S299 â€” bare Google-only login user (NO user_credentials row). The exact
// pre-state the admin set-password path provisions a password INTO: a team
// member who exists in `users` but has never had a credential created (the
// bulk migration only mints rows for legacy-hash accounts). No client, no
// credential â€” just the users row.
// ---------------------------------------------------------------------------

/** Monotonic uniquifier for default bare-user emails (clock-independent). */
let bareLoginUserSeedCounter = 0;

export interface SeedBareLoginUserOpts {
  /** Sign-in email (lowercased). Defaults to a unique `.invalid` synthetic. */
  email?: string;
  /** users.role value. Defaults to 'operator' (a Google-only team member). */
  role?: string;
  /** Set non-null to soft-delete the user. */
  userDeletedAt?: Date | null;
  /** Clock for created/updated stamps. Defaults to `new Date()`. */
  now?: Date;
}

export interface SeedBareLoginUserResult {
  userId: number;
  email: string;
  role: string;
}

/**
 * Seed ONE fresh Google-only team user with NO user_credentials row.
 */
export async function seedBareLoginUser(
  conn: Connection,
  opts: SeedBareLoginUserOpts = {}
): Promise<SeedBareLoginUserResult> {
  const role = opts.role ?? 'operator';
  const email = (
    opts.email ?? `pe-bare-${++bareLoginUserSeedCounter}@${PE_TEST_EMAIL_DOMAIN}`
  ).toLowerCase();
  const userDeletedAt = opts.userDeletedAt ?? null;
  const now = opts.now ?? new Date();

  const [userRes] = (await conn.execute(
    `INSERT INTO users (email, name, role, deleted_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [email, 'PE Bare Login User', role, userDeletedAt, now, now]
  )) as unknown as [InsertResult, unknown];

  return { userId: userRes.insertId, email, role };
}
