/**
 * packages/shared/src/totp.ts
 *
 * S98 — RFC 6238 TOTP implementation written from scratch per the owner's
 * sign-off. ~30 LOC of code, ~50 LOC of RFC 6238 Appendix B byte-for-byte
 * vector tests. Zero new npm deps; we own it.
 *
 * RFC 6238 TOTP: Time-based One-Time Password Algorithm
 *   - Builds on HOTP (RFC 4226) by using a time counter T = floor(unix /
 *     period) instead of an event counter.
 *   - SHA-1 is the canonical HMAC choice (matches Google Authenticator,
 *     1Password, Authy, Microsoft Authenticator, Aegis, et al.).
 *   - Default period is 30 seconds; default digits is 6.
 *
 * HOTP algorithm (per RFC 4226 §5.3):
 *   1. HS = HMAC-SHA1(K, C)   where C is the 8-byte big-endian counter
 *   2. offset = HS[19] & 0x0F          (low nibble of last byte)
 *   3. Truncated = (HS[offset]   & 0x7F) << 24
 *                | (HS[offset+1] & 0xFF) << 16
 *                | (HS[offset+2] & 0xFF) <<  8
 *                | (HS[offset+3] & 0xFF)
 *   4. OTP = Truncated mod 10^digits
 *
 * The base32 secret encoding is the de-facto standard for authenticator
 * apps (the otpauth:// URI also embeds the secret in base32).
 *
 * NO 'server-only' IMPORT (S63 codification) — consumed by web Server
 * Actions + a potential future scheduler. node:crypto is universally
 * available.
 *
 * NAMING CONVENTION — module-level TOTP primitives carry the SHORT
 * domain-neutral name (`generateTotpSecret` / `verifyTotpCode` /
 * `buildOtpauthUri`). Consumer modules wrap with surface-specific names
 * if needed (e.g. `two-factor.ts` exposes `generateRecoveryCodes` next to
 * these).
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Bytes of entropy for the TOTP secret. 20 bytes = 160 bits, matches
 * Google Authenticator + RFC 4226 default for SHA-1 HMAC. */
export const DEFAULT_TOTP_SECRET_BYTE_LENGTH = 20;

/** Code digit count. RFC 6238 supports 6/7/8; 6 is universal. */
export const DEFAULT_TOTP_DIGITS = 6;

/** Time-step period in seconds. RFC 6238 default. */
export const DEFAULT_TOTP_PERIOD_SECONDS = 30;

/** Time-window tolerance for verify. ±1 step (90s total) is the
 * canonical mitigation for clock-drift between server + user device. */
export const DEFAULT_TOTP_VERIFY_WINDOW = 1;

export type TotpAlgorithm = 'SHA1';

export interface GenerateTotpSecretOpts {
  /** Override the entropy budget. Defaults to 20 bytes. */
  byteLength?: number;
}

export interface GenerateTotpSecretResult {
  /** Raw secret bytes (server-side only — pass through to encrypt + verify). */
  secret: Buffer;
  /** Base32-encoded secret (UPPER, no padding) — embed in otpauth URI. */
  base32: string;
}

/**
 * Mint a fresh TOTP secret via CSPRNG. Returns both the raw bytes (for
 * persistence after encryption) AND the base32 representation (for the
 * otpauth:// URI + the manual-entry text the user can type into their
 * authenticator app).
 */
export function generateTotpSecret(opts: GenerateTotpSecretOpts = {}): GenerateTotpSecretResult {
  const byteLength = opts.byteLength ?? DEFAULT_TOTP_SECRET_BYTE_LENGTH;
  if (!Number.isInteger(byteLength) || byteLength < 16) {
    throw new RangeError(
      `generateTotpSecret: byteLength must be an integer >= 16; received ${byteLength}`
    );
  }
  const secret = randomBytes(byteLength);
  return { secret, base32: base32Encode(secret) };
}

export interface ComputeTotpCodeOpts {
  /** Raw secret bytes (NOT the base32 form). */
  secret: Buffer;
  /** Unix timestamp in SECONDS at which to compute. */
  unixSeconds: number;
  /** Defaults to 6. */
  digits?: number;
  /** Defaults to 30. */
  period?: number;
  /** Defaults to 'SHA1'. */
  algorithm?: TotpAlgorithm;
}

/**
 * Compute the TOTP code at the supplied unix time. Pure given the inputs.
 *
 * Returns a left-zero-padded numeric string of length `digits`. E.g.
 * `'094287'` not `94287`.
 */
export function computeTotpCode(opts: ComputeTotpCodeOpts): string {
  const digits = opts.digits ?? DEFAULT_TOTP_DIGITS;
  const period = opts.period ?? DEFAULT_TOTP_PERIOD_SECONDS;
  const algorithm = opts.algorithm ?? 'SHA1';

  if (digits < 6 || digits > 10) {
    throw new RangeError(`computeTotpCode: digits must be 6..10; received ${digits}`);
  }
  if (period <= 0 || !Number.isFinite(period)) {
    throw new RangeError(`computeTotpCode: period must be positive; received ${period}`);
  }
  if (!Number.isFinite(opts.unixSeconds)) {
    throw new RangeError(
      `computeTotpCode: unixSeconds must be finite; received ${opts.unixSeconds}`
    );
  }

  // Counter is floor(unixSeconds / period) as a 64-bit unsigned integer.
  // We use BigInt to avoid JS number-precision loss on the 8-byte
  // big-endian encoding (Date.now()/30 fits in 53-bit safe-integer range
  // until year ~3000, but defense-in-depth).
  const counter = BigInt(Math.floor(opts.unixSeconds / period));
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter, 0);

  const hmac = createHmac(algorithm.toLowerCase(), opts.secret).update(counterBuf).digest();

  // Dynamic truncation per RFC 4226 §5.3.
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const truncated =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);

  const code = truncated % 10 ** digits;
  return code.toString().padStart(digits, '0');
}

export interface VerifyTotpCodeOpts {
  /** Raw secret bytes (NOT the base32 form). */
  secret: Buffer;
  /** The code the user submitted (string; we don't trust shape). */
  code: string;
  /** Unix timestamp in SECONDS at which to verify. */
  unixSeconds: number;
  /** Steps of tolerance on each side. Default 1 → ±30s = 90s total window. */
  window?: number;
  /** Defaults to 6. */
  digits?: number;
  /** Defaults to 30. */
  period?: number;
  /** Defaults to 'SHA1'. */
  algorithm?: TotpAlgorithm;
}

export interface VerifyTotpCodeResult {
  /** True iff the code matches one of the time-windowed candidates. */
  valid: boolean;
  /** Which window matched (-window..+window), or null on no match. */
  matchedWindow: number | null;
}

/**
 * Verify a user-supplied TOTP code against the secret + tolerance window.
 * Uses constant-time comparison per candidate window via timingSafeEqual
 * to defend against timing attacks (small but principled).
 *
 * Trims + normalizes the input — accepts '094 287' / '094-287' as well as
 * '094287'. Rejects any non-digit characters (after normalization) by
 * returning valid=false WITHOUT consuming a rate-limit unit (callers
 * decide how to handle malformed input).
 */
export function verifyTotpCode(opts: VerifyTotpCodeOpts): VerifyTotpCodeResult {
  const window = opts.window ?? DEFAULT_TOTP_VERIFY_WINDOW;
  const digits = opts.digits ?? DEFAULT_TOTP_DIGITS;
  const period = opts.period ?? DEFAULT_TOTP_PERIOD_SECONDS;
  const algorithm = opts.algorithm ?? 'SHA1';

  if (typeof opts.code !== 'string') return { valid: false, matchedWindow: null };

  // Normalize: drop whitespace + hyphens; uppercase doesn't matter (digits).
  const normalized = opts.code.replace(/[\s-]/g, '');
  if (!/^\d+$/.test(normalized)) return { valid: false, matchedWindow: null };
  if (normalized.length !== digits) return { valid: false, matchedWindow: null };

  const candidateBuf = Buffer.from(normalized, 'utf8');

  for (let drift = -window; drift <= window; drift++) {
    const candidate = computeTotpCode({
      secret: opts.secret,
      unixSeconds: opts.unixSeconds + drift * period,
      digits,
      period,
      algorithm,
    });
    const candidateExpected = Buffer.from(candidate, 'utf8');
    // timingSafeEqual requires equal-length buffers; we already validated
    // length above.
    if (
      candidateExpected.length === candidateBuf.length &&
      timingSafeEqual(candidateExpected, candidateBuf)
    ) {
      return { valid: true, matchedWindow: drift };
    }
  }

  return { valid: false, matchedWindow: null };
}

export interface BuildOtpauthUriOpts {
  /** Display label for the user's account (typically their email). */
  accountName: string;
  /** Issuer label (the brand). */
  issuer: string;
  /** Base32-encoded secret (from generateTotpSecret). */
  base32Secret: string;
  /** Defaults to 6. */
  digits?: number;
  /** Defaults to 30. */
  period?: number;
  /** Defaults to 'SHA1'. */
  algorithm?: TotpAlgorithm;
}

/**
 * Build the otpauth:// URI per the de-facto Google Authenticator spec.
 * The QR code on the enrollment page renders this string.
 *
 * Format:
 *   otpauth://totp/{issuer}:{account}?secret={base32}&issuer={issuer}
 *     &algorithm={algorithm}&digits={digits}&period={period}
 *
 * The {issuer} appears BOTH in the path (label prefix) AND as a query
 * param. Authenticator apps use the query-param form for grouping +
 * display; the path form is the human-readable label.
 */
export function buildOtpauthUri(opts: BuildOtpauthUriOpts): string {
  const digits = opts.digits ?? DEFAULT_TOTP_DIGITS;
  const period = opts.period ?? DEFAULT_TOTP_PERIOD_SECONDS;
  const algorithm = opts.algorithm ?? 'SHA1';

  // Label: "{issuer}:{accountName}", both URL-encoded.
  const label = `${encodeURIComponent(opts.issuer)}:${encodeURIComponent(opts.accountName)}`;
  const params = new URLSearchParams({
    secret: opts.base32Secret,
    issuer: opts.issuer,
    algorithm,
    digits: String(digits),
    period: String(period),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// Base32 (RFC 4648 §6) encoder + decoder — UPPER alphabet, no padding by
// default (matches Google Authenticator + the de-facto otpauth:// spec).
// ---------------------------------------------------------------------------

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * Encode raw bytes as RFC 4648 base32 (UPPER alphabet, NO padding).
 *
 * Pure. Used by generateTotpSecret + the recovery-code formatter in
 * two-factor.ts (recovery codes use base32 alphabet for human-readable
 * uppercase-only output, even though their ENTROPY source is via
 * generateToken, not TOTP).
 */
export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >> bits) & 0x1f];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f];
  }
  return out;
}

/**
 * Decode an RFC 4648 base32 string (UPPER alphabet) back to bytes.
 * Tolerates lowercase + whitespace + padding `=` characters (defense for
 * users who type the secret manually). Throws on invalid characters.
 *
 * Used in unit tests + the future hand-typed-secret-entry path (if we
 * ship a manual-entry fallback for users without QR-capable devices).
 */
export function base32Decode(input: string): Buffer {
  const cleaned = input.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (!/^[A-Z2-7]*$/.test(cleaned)) {
    throw new Error(`base32Decode: invalid characters in input`);
  }

  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    const v = BASE32_ALPHABET.indexOf(ch);
    if (v < 0) throw new Error(`base32Decode: invalid char ${ch}`);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 0xff);
    }
  }

  return Buffer.from(out);
}
