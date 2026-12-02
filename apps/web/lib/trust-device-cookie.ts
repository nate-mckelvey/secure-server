/**
 * apps/web/lib/trust-device-cookie.ts
 *
 * S103 — Edge-runtime-safe HMAC sign + verify for the `portal_trusted_device`
 * cookie used by the middleware bypass-route flow. Closes carry-92 PERMANENTLY
 * (in tandem with the schema + Server Actions).
 *
 * Cookie value shape: `<plaintext>.<hmacBase64Url>`
 *   - `<plaintext>`     base64url CSPRNG token from
 *                       @client/shared.generateTrustedDeviceToken
 *   - `<hmacBase64Url>` HMAC-SHA-256 of `<plaintext>` keyed by AUTH_SECRET,
 *                       base64url-encoded (no padding)
 *
 * The HMAC is a defense-in-depth pre-check at the edge. The AUTHORIZATION
 * gate is the DB lookup of `hashTrustedDeviceToken(plaintext)` against
 * `user_trusted_devices.token_hash`. Codified S103 footgun: DO NOT trust
 * the cookie value at the cookie layer.
 *
 * Edge runtime (middleware) AND node runtime (Server Actions, route
 * handlers) both call into Web Crypto via `globalThis.crypto.subtle`. The
 * Edge Runtime does not expose `node:crypto`, so we deliberately route
 * through the cross-runtime API.
 *
 * HMAC-SECRET-RUNTIME-MISMATCH FOOTGUN (S103 codification):
 *   AUTH_SECRET rotation invalidates all minted trust cookies (HMAC verify
 *   fails). The next 2FA verify re-mints. Codify as "AUTH_SECRET rotation
 *   is a forced re-trust event for all trusted devices."
 */

const SUBTLE_PER_BUILD =
  globalThis.crypto?.subtle ??
  (() => {
    throw new Error(
      'trust-device-cookie: globalThis.crypto.subtle is unavailable. Edge runtime + Node 20+ are required.'
    );
  })();

/** Read AUTH_SECRET at call time. Throws if unset — Auth.js requires it
 * too, so any environment that can mint a session can also sign cookies. */
function getAuthSecretOrThrow(): string {
  const v = process.env.AUTH_SECRET;
  if (!v || v.trim().length === 0) {
    throw new Error('trust-device-cookie: AUTH_SECRET is not set. Required for HMAC signing.');
  }
  return v;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  // btoa is available in both edge + node 20+.
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function hmacSha256(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await SUBTLE_PER_BUILD.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await SUBTLE_PER_BUILD.sign('HMAC', key, enc.encode(message));
  return bytesToBase64Url(new Uint8Array(sig));
}

/** Sign a plaintext token into the cookie-ready value `<plaintext>.<sig>`. */
export async function signTrustDeviceCookieValue(plaintext: string): Promise<string> {
  const secret = getAuthSecretOrThrow();
  const sig = await hmacSha256(secret, plaintext);
  return `${plaintext}.${sig}`;
}

export type VerifyTrustDeviceCookieResult =
  | { ok: true; plaintext: string }
  | {
      ok: false;
      reason: 'invalid_shape' | 'invalid_hmac' | 'no_secret' | 'verify_threw';
    };

/** Verify a `<plaintext>.<sig>` cookie value. Returns the plaintext on
 * success; never throws — failures route through the discriminated outcome
 * so callers can audit + Sentry by reason. */
export async function verifyTrustDeviceCookieValue(
  rawCookie: string | null | undefined
): Promise<VerifyTrustDeviceCookieResult> {
  if (!rawCookie || typeof rawCookie !== 'string') {
    return { ok: false, reason: 'invalid_shape' };
  }
  const dot = rawCookie.lastIndexOf('.');
  if (dot <= 0 || dot >= rawCookie.length - 1) {
    return { ok: false, reason: 'invalid_shape' };
  }
  const plaintext = rawCookie.slice(0, dot);
  const submittedSig = rawCookie.slice(dot + 1);

  let secret: string;
  try {
    secret = getAuthSecretOrThrow();
  } catch {
    return { ok: false, reason: 'no_secret' };
  }

  let expectedSig: string;
  try {
    expectedSig = await hmacSha256(secret, plaintext);
  } catch {
    return { ok: false, reason: 'verify_threw' };
  }

  if (!constantTimeEqual(submittedSig, expectedSig)) {
    return { ok: false, reason: 'invalid_hmac' };
  }
  return { ok: true, plaintext };
}

/** Default Max-Age in seconds (30 days; matches Q1 sign-off). */
export const TRUST_DEVICE_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/** Short-lived marker cookie set by the bypass route to short-circuit
 * subsequent middleware passes within the session. Session-scope (no
 * Max-Age). Codified at S103 to avoid the loop where a stale JWT cookie
 * keeps triggering the bypass redirect. */
export const TRUST_DEVICE_APPLIED_MARKER_COOKIE_NAME = 'portal_trust_applied';
