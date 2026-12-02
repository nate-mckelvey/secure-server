/**
 * packages/shared/src/crypto.ts
 *
 * S97 — rule-of-three consolidation point for the token-lifecycle pattern.
 * Closes the N=2→N=3 trigger the S95 email-unsubscribe-tokens module
 * codified ("the next token-bearing surface (N=3) is the rule-of-three
 * trigger for consolidating into a shared crypto module at
 * @client/shared/crypto.ts"). The three consumers are:
 *
 *   1. S77 mcp_api_keys           — issueMcpApiKey + findMcpApiKeyByJwt
 *      (packages/db/src/issue-mcp-api-key.ts)
 *   2. S95 email_unsubscribe_tokens — generate/hash/build/computeExpiry
 *      (packages/shared/src/email-unsubscribe-tokens.ts; re-exports from here)
 *   3. S97 account_security_tokens  — generate/hash/build/computeExpiry
 *      (packages/shared/src/account-security-tokens.ts; uses these directly)
 *
 * SECURITY CONTRACT (load-bearing — DO NOT change without a parity test
 * update):
 *
 *   - `hashToken(plaintext)` MUST be byte-for-byte identical to the prior
 *     inline expressions in S77 + S95 — `createHash('sha256').update(s).digest('hex')`.
 *     A dedicated parity test (crypto.test.ts) loads the same fixtures the
 *     two prior modules' tests use and asserts the hex output matches. If
 *     this test ever fails, the consolidation has accidentally broken the
 *     hash contract — existing mcp_api_keys + email_unsubscribe_tokens rows
 *     in prod would no longer resolve.
 *
 *   - `generateToken(byteLength)` MUST source from `node:crypto.randomBytes`
 *     (CSPRNG). The base64url encoding is intentional — URL-safe alphabet
 *     (A-Z, a-z, 0-9, '-', '_'), no padding, so the plaintext can be
 *     embedded as a URL query param without further encoding.
 *
 *   - Plaintext NEVER persisted in audit_log / Sentry / logger / Resend
 *     tags. Codified at S95 (element 1). The plaintext flows EXACTLY twice:
 *     into the email body verbatim AND into a per-call DB INSERT of the
 *     hash. After the function returns, the caller MUST drop the plaintext.
 *
 * NO 'server-only' IMPORT — codified S63 (would crash non-Next runtimes
 * like seed scripts + the worker). `node:crypto` is available in both
 * Node.js + Next.js server contexts.
 *
 * NAMING CONVENTION — module-level token primitives carry the SHORT name
 * (`generateToken` / `hashToken` / `computeTokenExpiry` / `buildTokenLink`).
 * Consumer modules wrap with surface-specific names (e.g.
 * `generateUnsubscribeToken` from email-unsubscribe-tokens.ts re-exports
 * `generateToken` with a default byteLength of 32). This keeps the
 * consolidation backwards-compatible — the prior inline modules can
 * continue to expose their surface-specific names while delegating to the
 * canonical primitives here.
 */

import { createHash, randomBytes } from 'node:crypto';

/**
 * Default token entropy budget in bytes. 32 bytes = 256-bit CSPRNG entropy.
 * Brute-force-infeasible without rate-limiting; rate-limiting is defense-
 * in-depth.
 */
export const DEFAULT_TOKEN_BYTE_LENGTH = 32;

/**
 * Milliseconds per day — precomputed constant for expiry math. Pure
 * constant; no env or runtime dependency.
 */
export const CRYPTO_MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Supported hash algorithms for `hashToken`. SHA-256 is the canonical
 * choice (matches S77 + S95 + Stripe / GitHub / OpenAI API-key fingerprint
 * conventions; high-entropy CSPRNG tokens don't need bcrypt/argon2).
 *
 * Restricted to a literal union to prevent accidental drift (e.g. passing
 * 'sha1' or a typo). New algos require an explicit allowlist update +
 * parity-test update.
 */
export type SupportedHashAlgo = 'sha256';

export interface GeneratedToken {
  /**
   * The plaintext token in base64url encoding (URL-safe alphabet — no
   * padding, no '+' or '/'). For 32 bytes input: 43 chars output.
   *
   * Caller MUST embed this verbatim in its delivery channel (email body,
   * URL) and then DROP. NEVER log, persist, or forward as a Resend tag /
   * Sentry breadcrumb / audit_log payload.
   */
  plaintext: string;
  /**
   * SHA-256 hex digest of the plaintext (64 chars). What gets persisted in
   * the consumer's `*_token_hash` column.
   */
  hash: string;
}

/**
 * Mint a fresh CSPRNG-sourced token. Returns the plaintext + hash pair.
 *
 * Pure modulo the CSPRNG source — `node:crypto.randomBytes` is the
 * canonical primitive; no env or runtime dependency.
 *
 * The default 32-byte length matches S77 + S95 + S97 consumer surfaces.
 * Callers can override for surface-specific entropy budgets, but anything
 * below 16 bytes (128 bits) is rejected with a runtime error to defend
 * against accidental low-entropy drift.
 */
export function generateToken(byteLength: number = DEFAULT_TOKEN_BYTE_LENGTH): GeneratedToken {
  if (!Number.isInteger(byteLength) || byteLength < 16) {
    throw new RangeError(
      `generateToken: byteLength must be an integer >= 16; received ${byteLength}`
    );
  }
  const buf = randomBytes(byteLength);
  const plaintext = buf.toString('base64url');
  const hash = hashToken(plaintext);
  return { plaintext, hash };
}

/**
 * Compute the hex digest of a plaintext token under the supplied
 * algorithm. Deterministic — same input always produces the same output.
 *
 * Defaults to SHA-256 for compatibility with the S77 + S95 inline
 * primitives this function consolidates. A dedicated parity test asserts
 * byte-for-byte equivalence with `createHash('sha256').update(s).digest('hex')`.
 */
export function hashToken(plaintext: string, algo: SupportedHashAlgo = 'sha256'): string {
  return createHash(algo).update(plaintext).digest('hex');
}

/**
 * Compute the expiry timestamp from an issuance moment + day budget. Pure;
 * no Date.now() side-effect (caller supplies `issuedAt`).
 *
 * Used by token-issuer surfaces to compute the `expires_at` column value
 * at INSERT time. Caller is expected to persist BOTH `issued_at` + the
 * computed `expires_at` so the redeem path can discriminate expired-vs-
 * valid by direct column comparison rather than re-deriving the window.
 */
export function computeTokenExpiry(issuedAt: Date, days: number): Date {
  if (!Number.isFinite(days) || days <= 0) {
    throw new RangeError(
      `computeTokenExpiry: days must be a positive finite number; received ${days}`
    );
  }
  return new Date(issuedAt.getTime() + days * CRYPTO_MS_PER_DAY);
}

export interface BuildTokenLinkOptions {
  /**
   * The CSPRNG plaintext to embed as the `?token=<plaintext>` query param.
   * Caller MUST drop after this call.
   */
  plaintext: string;
  /**
   * Absolute or relative base URL (e.g. `'https://portal.example.com/unsubscribe'`
   * or `'/account/security/confirm'`). The token is appended as a URL-encoded
   * query param.
   */
  baseUrl: string;
  /**
   * Optional override for the query-param name. Defaults to `'token'`
   * (matches S95 unsubscribe + S97 account-security conventions).
   */
  paramName?: string;
}

/**
 * Build a user-facing URL that embeds the plaintext token as a query param.
 * Uses URLSearchParams to URL-encode safely (base64url is already URL-safe
 * but the encoder is defensive against future plaintext encoding changes).
 *
 * Pure + exported for unit-test assertion. Callers wrap with surface-
 * specific names (`buildUnsubscribeLink`, `buildAccountSecurityConfirmLink`).
 */
export function buildTokenLink(opts: BuildTokenLinkOptions): string {
  const paramName = opts.paramName ?? 'token';
  const params = new URLSearchParams({ [paramName]: opts.plaintext });
  return `${opts.baseUrl}?${params.toString()}`;
}
