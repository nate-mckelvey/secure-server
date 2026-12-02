/**
 * packages/shared/src/encryption.ts
 *
 * S98 — FIRST symmetric-encryption-at-rest primitive in the codebase.
 *
 * Distinct from @client/shared/crypto.ts (S97), which is a ONE-WAY hash
 * primitive: SHA-256 produces a digest that cannot be reversed back into
 * the original plaintext. Hashing is appropriate for tokens (mcp_api_keys,
 * email_unsubscribe_tokens, account_security_tokens, recovery codes) where
 * the only operation needed is "did this plaintext produce that hash?"
 *
 * S98 introduces a NEW primitive type because TOTP shared secrets need
 * REVERSIBLE encryption — the server must be able to recompute the current
 * 6-digit code from the original secret on every sign-in verification.
 * Hashing wouldn't work. We use AES-256-GCM (NIST SP 800-38D, FIPS 140-2
 * Approved):
 *
 *   - 256-bit key — sourced from the TOTP_ENCRYPTION_KEY env var
 *     (base64-encoded 32-byte CSPRNG value; generate via
 *     `openssl rand -base64 32`).
 *   - 96-bit (12-byte) random IV per encrypt call — GCM standard; CSPRNG
 *     via node:crypto.randomBytes. NEVER reuse an IV with the same key
 *     (catastrophic for GCM — recovers the auth key).
 *   - 128-bit auth tag — verified on decrypt; tampered ciphertext (or
 *     wrong key) fails verification and throws.
 *
 * Encrypted blob wire format (single base64-encoded string):
 *
 *   base64( <12-byte IV> || <16-byte auth tag> || <ciphertext> )
 *
 * Persisted in `user_2fa_secrets.encrypted_secret`. Includes the IV +
 * auth tag inline so the row is self-contained; no separate columns
 * needed. Caller passes the blob back to `decrypt()` verbatim.
 *
 * KEY ROTATION (carry-90; deferred to S99+):
 *   `encryption_key_id` parameter is wired but defaults to 'default' at
 *   S98. Future rotation re-encrypts existing rows with a new key id
 *   without a schema change.
 *
 * NO 'server-only' IMPORT (S63 codification) — consumed by web Server
 * Actions + a potential future scheduler cleanup cron + worker. The
 * node:crypto API is universally available in Node.js + Next.js server
 * contexts.
 *
 * NEVER PERSIST THE KEY ANYWHERE BUT THE ENV VAR. Codified as the
 * "TOTP_ENCRYPTION_KEY MISCONFIGURED FOOTGUN" in the S98 brief — when
 * unset OR malformed, consumers MUST hard-fail rather than fall back to
 * a hardcoded default.
 */

import {
  type CipherGCM,
  type DecipherGCM,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/** AES-256-GCM standard parameters. Do NOT change without a parity-test
 * update — re-encrypting prod rows requires a key rotation runbook. */
const ALGORITHM = 'aes-256-gcm';
const KEY_BYTE_LENGTH = 32; // 256 bits
const IV_BYTE_LENGTH = 12; // 96 bits — GCM standard
const AUTH_TAG_BYTE_LENGTH = 16; // 128 bits

/** Default key id when none supplied. Future rotation uses non-default ids. */
export const DEFAULT_ENCRYPTION_KEY_ID = 'default';

/** Discriminated outcome when key decoding fails. Distinct error type
 * keeps the consumer (Server Actions) able to surface a typed
 * `TwoFactorMisconfiguredError` cleanly rather than catching a generic
 * Error. */
export class InvalidEncryptionKeyError extends Error {
  constructor(reason: string) {
    super(`TOTP_ENCRYPTION_KEY is invalid: ${reason}`);
    this.name = 'InvalidEncryptionKeyError';
  }
}

/** Thrown by decrypt() when the auth tag fails verification (tampered
 * ciphertext, wrong key, mid-storage corruption). Surfaces as
 * `TwoFactorDecryptionFailedError` at the action layer. */
export class DecryptionFailedError extends Error {
  constructor(reason: string) {
    super(`Decryption failed: ${reason}`);
    this.name = 'DecryptionFailedError';
  }
}

export interface EncryptResult {
  /** Base64-encoded `iv || authTag || ciphertext` blob. Persist as-is. */
  encryptedBlob: string;
  /** Key id used for this encryption. At S98 always DEFAULT_ENCRYPTION_KEY_ID. */
  encryptionKeyId: string;
}

export interface EncryptOpts {
  /** UTF-8 plaintext to encrypt (e.g. base32 TOTP secret). */
  plaintext: string;
  /** 32-byte (256-bit) symmetric key. Base64-decoded form. */
  key: Buffer;
  /** Optional key id annotation. Defaults to DEFAULT_ENCRYPTION_KEY_ID. */
  encryptionKeyId?: string;
}

export interface DecryptOpts {
  /** Base64 blob produced by encrypt(). */
  encryptedBlob: string;
  /** 32-byte symmetric key matching the one used to encrypt. */
  key: Buffer;
}

/**
 * Encrypt a plaintext string with AES-256-GCM. Generates a fresh random
 * IV per call (NEVER reuses across calls — would catastrophically break
 * GCM auth-key confidentiality).
 *
 * Pure modulo the CSPRNG IV source.
 */
export function encrypt(opts: EncryptOpts): EncryptResult {
  assertKeyShape(opts.key);

  const iv = randomBytes(IV_BYTE_LENGTH);
  const cipher = createCipheriv(ALGORITHM, opts.key, iv) as CipherGCM;
  const ciphertext = Buffer.concat([cipher.update(opts.plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  if (authTag.length !== AUTH_TAG_BYTE_LENGTH) {
    // Defensive — node:crypto contract is to always produce a 16-byte
    // tag for GCM but assert anyway.
    throw new Error(
      `encrypt: unexpected auth tag length ${authTag.length} (expected ${AUTH_TAG_BYTE_LENGTH})`
    );
  }

  const blob = Buffer.concat([iv, authTag, ciphertext]).toString('base64');

  return {
    encryptedBlob: blob,
    encryptionKeyId: opts.encryptionKeyId ?? DEFAULT_ENCRYPTION_KEY_ID,
  };
}

/**
 * Decrypt a blob previously produced by `encrypt()`. Verifies the GCM
 * auth tag before returning; throws `DecryptionFailedError` on any
 * tampering (wrong key, mutated ciphertext, mutated auth tag, mutated IV).
 *
 * Returns the original UTF-8 plaintext on success.
 */
export function decrypt(opts: DecryptOpts): string {
  assertKeyShape(opts.key);

  let raw: Buffer;
  try {
    raw = Buffer.from(opts.encryptedBlob, 'base64');
  } catch {
    throw new DecryptionFailedError('blob is not valid base64');
  }

  // Minimum is IV + auth tag (28 bytes); ciphertext can be zero bytes
  // (empty plaintext is a legal AES-GCM input).
  if (raw.length < IV_BYTE_LENGTH + AUTH_TAG_BYTE_LENGTH) {
    throw new DecryptionFailedError(
      `blob too short (${raw.length} bytes; minimum ${IV_BYTE_LENGTH + AUTH_TAG_BYTE_LENGTH})`
    );
  }

  const iv = raw.subarray(0, IV_BYTE_LENGTH);
  const authTag = raw.subarray(IV_BYTE_LENGTH, IV_BYTE_LENGTH + AUTH_TAG_BYTE_LENGTH);
  const ciphertext = raw.subarray(IV_BYTE_LENGTH + AUTH_TAG_BYTE_LENGTH);

  let decipher: DecipherGCM;
  try {
    decipher = createDecipheriv(ALGORITHM, opts.key, iv) as DecipherGCM;
    decipher.setAuthTag(authTag);
  } catch (err) {
    throw new DecryptionFailedError(
      `cipher init failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  try {
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  } catch (err) {
    // node:crypto throws "Unsupported state or unable to authenticate data"
    // when the GCM auth tag check fails. Wrap into the typed error.
    throw new DecryptionFailedError(
      err instanceof Error ? err.message : 'auth tag verification failed'
    );
  }
}

/**
 * Decode a base64 key string (e.g. the value of process.env.TOTP_ENCRYPTION_KEY)
 * into a 32-byte Buffer. Throws `InvalidEncryptionKeyError` with an
 * explicit reason when the value is missing, the wrong byte length, or
 * not valid base64.
 *
 * Callers pass the decoded Buffer to encrypt() / decrypt(). The decoding
 * happens once per process at most (callers typically cache).
 */
export function decodeBase64Key(raw: string | undefined | null): Buffer {
  if (raw === undefined || raw === null || raw.trim() === '') {
    throw new InvalidEncryptionKeyError('env var unset or empty');
  }

  let decoded: Buffer;
  try {
    decoded = Buffer.from(raw, 'base64');
  } catch {
    throw new InvalidEncryptionKeyError('not valid base64');
  }

  if (decoded.length !== KEY_BYTE_LENGTH) {
    throw new InvalidEncryptionKeyError(
      `decoded length is ${decoded.length} bytes; expected ${KEY_BYTE_LENGTH}`
    );
  }

  // Sanity-check: reject obviously-bad fixtures (all zero / all 0xFF).
  // Doesn't catch every weak key but flags the obvious mistakes.
  const allZero = Buffer.alloc(KEY_BYTE_LENGTH, 0);
  const allFf = Buffer.alloc(KEY_BYTE_LENGTH, 0xff);
  if (timingSafeEqual(decoded, allZero) || timingSafeEqual(decoded, allFf)) {
    throw new InvalidEncryptionKeyError('key is a trivially-weak fixture (all-zero or all-0xFF)');
  }

  return decoded;
}

/**
 * Read the TOTP_ENCRYPTION_KEY env var + decode. Throws
 * `InvalidEncryptionKeyError` on any failure. Caller (Server Actions)
 * wraps with their typed `TwoFactorMisconfiguredError` for user-facing
 * surface.
 *
 * Optional env override for testing.
 */
export function loadTotpEncryptionKeyFromEnv(env?: Record<string, string | undefined>): Buffer {
  const source = env ?? process.env;
  return decodeBase64Key(source.TOTP_ENCRYPTION_KEY);
}

/**
 * Read TOTP_ENCRYPTION_KEY_SECONDARY — the previous-key fallback during a
 * dual-key rotation transition. Returns `null` when unset (the steady
 * state); throws `InvalidEncryptionKeyError` when set-but-malformed (so
 * a typo at rotation time hard-fails instead of silently disabling the
 * fallback).
 *
 * See `docs/runbooks/totp-encryption-key-rotation.md` for the rotation
 * procedure that toggles this env var.
 */
export function loadTotpEncryptionKeySecondaryFromEnv(
  env?: Record<string, string | undefined>
): Buffer | null {
  const source = env ?? process.env;
  const raw = source.TOTP_ENCRYPTION_KEY_SECONDARY;
  if (raw === undefined || raw === null || raw.trim() === '') {
    return null;
  }
  return decodeBase64Key(raw);
}

export interface DecryptWithFallbackOpts {
  /** Base64 blob produced by encrypt(). */
  encryptedBlob: string;
  /** Current canonical key — tried first. */
  primaryKey: Buffer;
  /** Previous key kept readable during a rotation transition; null in
   * steady state. */
  secondaryKey?: Buffer | null;
}

export interface DecryptWithFallbackResult {
  plaintext: string;
  /** Which key successfully decrypted. Callers can use this to trigger a
   * lazy re-encrypt-with-primary at the call site (codified in the
   * rotation runbook). */
  usedKey: 'primary' | 'secondary';
}

/**
 * Decrypt a blob, trying the primary key first and falling back to the
 * secondary key if it's present AND primary fails the GCM auth-tag check.
 *
 * Steady state (`secondaryKey === null` or omitted): identical behavior
 * to plain `decrypt()` — auth-tag failures propagate as
 * `DecryptionFailedError`.
 *
 * Rotation transition (`secondaryKey !== null`): GCM auth-tag mismatch on
 * primary triggers a single secondary attempt. The secondary attempt's
 * outcome is the function's outcome (success returns plaintext + usedKey;
 * failure re-throws the SECONDARY error, NOT the primary, since the
 * secondary is the older key whose error message is more informative
 * for diagnosing a stale-blob mismatch). Non-auth-tag errors from the
 * primary (e.g. malformed base64) propagate immediately — fallback is
 * only meaningful for the key-mismatch failure mode.
 *
 * DUAL-KEY-TRANSITION-WINDOW FOOTGUN (S106 codification): the secondary
 * MUST stay readable for the full transition window (30 days for TOTP
 * per the runbook). Removing too early breaks decrypt for users who
 * haven't signed in since the rotation. Once the bulk-re-encrypt /
 * lazy-re-encrypt loop has covered the active user base, drop the
 * secondary env var.
 */
export function decryptWithFallback(opts: DecryptWithFallbackOpts): DecryptWithFallbackResult {
  try {
    const plaintext = decrypt({ encryptedBlob: opts.encryptedBlob, key: opts.primaryKey });
    return { plaintext, usedKey: 'primary' };
  } catch (primaryErr) {
    if (!(primaryErr instanceof DecryptionFailedError) || !opts.secondaryKey) {
      throw primaryErr;
    }
    // Auth-tag (or related) mismatch on primary AND a secondary is
    // present. Try the secondary; let its outcome win.
    const plaintext = decrypt({ encryptedBlob: opts.encryptedBlob, key: opts.secondaryKey });
    return { plaintext, usedKey: 'secondary' };
  }
}

function assertKeyShape(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTE_LENGTH) {
    throw new InvalidEncryptionKeyError(
      `key must be a ${KEY_BYTE_LENGTH}-byte Buffer; received ${
        Buffer.isBuffer(key) ? `${key.length}-byte Buffer` : typeof key
      }`
    );
  }
}
