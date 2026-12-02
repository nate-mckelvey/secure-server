/**
 * apps/web/lib/push-challenge-cookie.ts
 *
 * S105 — HMAC-signed cookie for the push 2FA sign-in challenge.
 *
 * Pattern: stateless server-side store via an HMAC-signed cookie scoped to
 * /api/auth/push-verify (matches the S102 webauthn challenge cookie pattern;
 * webauthn used the @simplewebauthn/server library's own cryptographic
 * envelope to verify the challenge — push doesn't use a third-party lib for
 * verify, so we HMAC the {userId, matchNumber, challengeTokenHash, exp}
 * envelope here using AUTH_SECRET).
 *
 * Codified NUMBER_MATCHING_SERVER_STORAGE FOOTGUN — the HMAC-signed cookie
 * IS the server-side store. The AUTH_SECRET serves as the cryptographic
 * root; the cookie travels via HTTP-only + secure + sameSite=strict to
 * prevent CSRF / cross-origin theft. No DB write/read is required for the
 * challenge phase, keeping the sign-in critical path lean.
 *
 * Cookie shape:
 *   "<base64url(payloadJson)>.<base64url(hmacSha256(payloadJson, AUTH_SECRET))>"
 *
 * Verify outcomes:
 *   - ok       → payload returned; caller compares tappedNumber to matchNumber
 *   - expired  → cookie payload's exp is in the past
 *   - invalid  → HMAC mismatch / malformed format / parse failure
 */

import crypto from 'node:crypto';

export const PUSH_CHALLENGE_COOKIE_NAME = '__push_signin_challenge';
export const PUSH_CHALLENGE_COOKIE_PATH = '/api/auth/push-verify';
export const PUSH_CHALLENGE_TTL_SECONDS = 5 * 60;

/**
 * S107 — Parallel cookie name + path scope for the enrollment-test-push
 * round-trip. Scoped to /api/auth/push-test-verify ONLY so cross-flow cookie
 * poisoning is impossible (PUSH-CHALLENGE-COOKIE-PATH-SCOPE FOOTGUN). Same
 * HMAC primitive (signPushChallengeCookieWithName / verify counterpart) +
 * same 5min TTL as the sign-in cookie.
 */
export const PUSH_TEST_CHALLENGE_COOKIE_NAME = '__push_test_challenge';
export const PUSH_TEST_CHALLENGE_COOKIE_PATH = '/api/auth/push-test-verify';
export const PUSH_TEST_CHALLENGE_TTL_SECONDS = 5 * 60;

export interface PushChallengePayload {
  /** Owning user id. Cross-user replay defense: verify must match the
   *  currently-signed-in user. */
  userId: number;
  /** The matchNumber the user MUST tap. */
  matchNumber: number;
  /** SHA-256 hex of the challenge plaintext echoed by the SW. The verify
   *  path re-hashes the SW-submitted plaintext + compares. */
  challengeTokenHash: string;
  /** Unix ms when the cookie payload expires. */
  expiresAtMs: number;
}

export type VerifyPushChallengeOutcome =
  | { kind: 'ok'; payload: PushChallengePayload }
  | { kind: 'expired'; payload: PushChallengePayload }
  | { kind: 'invalid'; reason: string };

function getAuthSecretOrThrow(): string {
  const v = process.env.AUTH_SECRET;
  if (!v || v.trim().length === 0) {
    throw new Error('push-challenge-cookie: AUTH_SECRET is not set');
  }
  return v;
}

function base64UrlEncodeUtf8(s: string): string {
  return Buffer.from(s, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64UrlDecodeUtf8(b64u: string): string {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function base64UrlEncodeBytes(bytes: Buffer): string {
  return bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecodeBytes(b64u: string): Buffer {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

function constantTimeEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * HMAC-sign a fresh challenge payload into the cookie value.
 */
export async function signPushChallengeCookie(payload: PushChallengePayload): Promise<string> {
  const secret = getAuthSecretOrThrow();
  const json = JSON.stringify(payload);
  const payloadB64 = base64UrlEncodeUtf8(json);
  const hmac = crypto.createHmac('sha256', secret).update(payloadB64).digest();
  const sigB64 = base64UrlEncodeBytes(hmac);
  return `${payloadB64}.${sigB64}`;
}

/**
 * Verify the cookie value's HMAC + expiry. Returns discriminated outcome.
 */
export async function verifyPushChallengeCookie(
  value: string
): Promise<VerifyPushChallengeOutcome> {
  if (typeof value !== 'string' || value.length === 0) {
    return { kind: 'invalid', reason: 'empty' };
  }
  const dot = value.indexOf('.');
  if (dot <= 0 || dot === value.length - 1) {
    return { kind: 'invalid', reason: 'malformed' };
  }
  const payloadB64 = value.slice(0, dot);
  const sigB64 = value.slice(dot + 1);

  let secret: string;
  try {
    secret = getAuthSecretOrThrow();
  } catch (err) {
    return {
      kind: 'invalid',
      reason: err instanceof Error ? err.message : 'AUTH_SECRET missing',
    };
  }

  const expectedHmac = crypto.createHmac('sha256', secret).update(payloadB64).digest();
  let providedHmac: Buffer;
  try {
    providedHmac = base64UrlDecodeBytes(sigB64);
  } catch {
    return { kind: 'invalid', reason: 'malformed signature' };
  }
  if (!constantTimeEqual(expectedHmac, providedHmac)) {
    return { kind: 'invalid', reason: 'hmac mismatch' };
  }

  let payload: PushChallengePayload;
  try {
    payload = JSON.parse(base64UrlDecodeUtf8(payloadB64)) as PushChallengePayload;
  } catch {
    return { kind: 'invalid', reason: 'payload parse failed' };
  }

  if (
    typeof payload.userId !== 'number' ||
    typeof payload.matchNumber !== 'number' ||
    typeof payload.challengeTokenHash !== 'string' ||
    typeof payload.expiresAtMs !== 'number'
  ) {
    return { kind: 'invalid', reason: 'payload shape invalid' };
  }

  if (payload.expiresAtMs <= Date.now()) {
    return { kind: 'expired', payload };
  }

  return { kind: 'ok', payload };
}
