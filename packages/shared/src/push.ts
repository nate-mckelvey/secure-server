/**
 * packages/shared/src/push.ts
 *
 * Path-AH-push-notification-2fa / S105 — Web Push primitives for the user-
 * facing browser-notification 2FA surface. FOURTH member of the S98 2FA
 * enrollment class (TOTP S98 + WebAuthn S102 + Trusted-device S103 + Push
 * S105) — promotes the class abstraction from "rule-of-three CONFIRMED at
 * S103" to "PRODUCTION-CANONICAL at N=4".
 *
 * Shape clones the S102 webauthn module exactly with web-push primitives
 * swapped in. Lives HERE (not under apps/web) so non-Next runtimes (worker,
 * scheduler — if a future cron touches push rows) can import them too. NO
 * 'server-only' (S63 codification).
 *
 * Number-matching defense (S105 canonical — codified PUSH_FATIGUE_FOOTGUN):
 *   Plain "approve / deny" push 2FA suffers from a documented attack where
 *   the attacker spams the user with sign-in attempts until the user taps
 *   "approve" out of fatigue. Defense: the server emits ONE matchNumber
 *   (0-99) plus 2 decoys; the client SW renders 3 buttons (with the 3 numbers
 *   in random visual order); the user must tap the SAME number shown on the
 *   sign-in screen. Mismatched tap → reject + audit row + rate-limit increment.
 *   This is the canonical defense per Microsoft / Google / Okta push-2FA
 *   implementations.
 *
 * Storage shape (S105 codification — locked in by parity tests in the
 * Wave-1 helper test file):
 *   subscription.endpoint   → VARCHAR(2048), the push provider URL per RFC
 *                              8030 (column UNIQUE). Stored VERBATIM
 *                              (PUSH_ENDPOINT_FORMAT FOOTGUN).
 *   subscription.p256dhKey  → BLOB, ECDH P-256 uncompressed public key (65
 *                              raw bytes). The web-push lib expects raw
 *                              Uint8Array on the encrypt path; round-trip
 *                              base64 introduces error-prone surface.
 *   subscription.authKey    → BLOB, 16-byte shared auth secret used in
 *                              HKDF derivation for AES-128-GCM encryption.
 *
 * VAPID identity (RFC 8292):
 *   VAPID_PUBLIC_KEY  + NEXT_PUBLIC_VAPID_PUBLIC_KEY (mirror to client)
 *   VAPID_PRIVATE_KEY (server-only; NEVER persisted to DB / Sentry / logs)
 *   VAPID_SUBJECT     ('mailto:support@example.com' per RFC requirement)
 *   Resolved at CALL-time (not module-init) so tests / dev can flip env vars
 *   between cases without restarting the module. Codified
 *   VAPID_KEY_STORAGE FOOTGUN — private key MUST stay in env only.
 *
 * Rate-limit (FIFTH consumer of S99 per-key — rule-of-five — extends the
 * S104 canonical-permanent codification at N=5):
 *   - PUSH_ENROLL_VERIFY_MAX_PER_HOUR = 5  (mirrors TOTP + WebAuthn enroll)
 *   - PUSH_SIGNIN_VERIFY_MAX_PER_HOUR = 10 (mirrors webauthn sign-in cadence)
 *
 * Multi-subscription support:
 *   MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER = 5 (matches webauthn — supports
 *   desktop browser + mobile browser + 3 backups). Enforce at the action
 *   layer by counting active subscriptions BEFORE storing the new one.
 *
 * Recovery codes (inherited from S98):
 *   SHARED across TOTP + WebAuthn + Push (method-agnostic). The user_2fa_
 *   recovery_codes table from S98 stays unchanged; redeemRecoveryCodeByHash
 *   works from any method's sign-in branch.
 *
 * 410 Gone handling (load-bearing per S105 codification — codified
 * 410_GONE_SUBSCRIPTION_EXPIRED FOOTGUN):
 *   When the push provider returns 410, the browser-side subscription is
 *   dead (user revoked notification permission OR uninstalled the browser).
 *   The helper soft-deletes the row immediately; do NOT retry. The
 *   sendPushToSubscription discriminated outcome surfaces this branch
 *   explicitly.
 *
 * Payload size constraint:
 *   Web Push max payload is 4KB AFTER encryption. The number-matching
 *   payload is ~200 bytes so headroom is fine; codified PAYLOAD_TOO_LARGE
 *   FOOTGUN for future expansion guard.
 */

import { randomInt } from 'node:crypto';
import webpush, { type PushSubscription, type RequestOptions } from 'web-push';

// ---------------------------------------------------------------------------
// Config — resolved at call time so tests / dev can flip env
// ---------------------------------------------------------------------------

export function getVapidPublicKey(): string {
  const v = process.env.VAPID_PUBLIC_KEY;
  if (!v || v.trim().length === 0) {
    throw new PushMisconfiguredError('VAPID_PUBLIC_KEY is not set');
  }
  return v.trim();
}

export function getVapidPrivateKey(): string {
  const v = process.env.VAPID_PRIVATE_KEY;
  if (!v || v.trim().length === 0) {
    throw new PushMisconfiguredError('VAPID_PRIVATE_KEY is not set');
  }
  return v.trim();
}

export function getVapidSubject(): string {
  const v = process.env.VAPID_SUBJECT;
  if (!v || v.trim().length === 0) {
    return 'mailto:support@example.com';
  }
  return v.trim();
}

// ---------------------------------------------------------------------------
// VAPID rotation transition — `_NEW`-suffixed env var awareness (S129)
//
// During the 60-day re-enrollment window described in
// `docs/runbooks/vapid-private-key-rotation.md` §3, the operator stages
// the NEW keypair as `_NEW`-suffixed env vars while the canonical vars
// (`VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`) still hold the OLD values.
// Existing push subscriptions continue receiving sends signed with the
// OLD private key (the only key the push provider will honor for those
// endpoints). New enrollments during the window mint subscriptions
// against the NEW public key so the resulting endpoint URLs survive
// past cutover.
//
// Asymmetric semantics (codified VAPID-ROTATION-INVALIDATES-
// SUBSCRIPTIONS / VAPID-NO-DUAL-KEY at S106):
//   - Send path        → canonical OLD via getVapidPublicKey() / Private
//   - Enrollment path  → NEW (when set) via
//     getVapidPublicKeyForNewEnrollments(), else canonical OLD
//
// NO-SILENT-DISABLE (S106 codification, extended at S128 for banner
// config): a malformed `_NEW` value throws rather than silently
// degrading to the OLD key. A rotation-prep typo must surface immediately.
// ---------------------------------------------------------------------------

type VapidEnvSource = { readonly [key: string]: string | undefined };

// Base64url alphabet (RFC 4648 §5) plus optional `=` padding. VAPID
// public key is 65 bytes uncompressed P-256 (88 chars b64url); private
// key is 32 bytes ECDSA scalar (44 chars b64url). We don't enforce
// length here — the web-push library validates at first-use — but we
// reject obviously-malformed values (spaces, quotes, non-b64url chars)
// to catch operator typos.
const VAPID_KEY_VALID_CHARS = /^[A-Za-z0-9_=-]+$/;

/**
 * Returns the value of `VAPID_PUBLIC_KEY_NEW` when set + valid, or null
 * when the env var is unset / empty / whitespace-only. Throws
 * PushMisconfiguredError when the value is set but contains characters
 * outside the base64url alphabet (NO-SILENT-DISABLE).
 *
 * Intended for use during a VAPID rotation transition window. Outside
 * the window the env var is unset and this returns null on every call.
 */
export function getVapidPublicKeyNewOrNull(env: VapidEnvSource = process.env): string | null {
  const raw = env.VAPID_PUBLIC_KEY_NEW;
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (!VAPID_KEY_VALID_CHARS.test(trimmed)) {
    throw new PushMisconfiguredError(
      'VAPID_PUBLIC_KEY_NEW is set but is not a valid base64url-encoded key ' +
        '(NO-SILENT-DISABLE: must be base64url characters with optional `=` padding).'
    );
  }
  return trimmed;
}

/**
 * Symmetric for VAPID_PRIVATE_KEY_NEW. See getVapidPublicKeyNewOrNull.
 */
export function getVapidPrivateKeyNewOrNull(env: VapidEnvSource = process.env): string | null {
  const raw = env.VAPID_PRIVATE_KEY_NEW;
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (!VAPID_KEY_VALID_CHARS.test(trimmed)) {
    throw new PushMisconfiguredError(
      'VAPID_PRIVATE_KEY_NEW is set but is not a valid base64url-encoded key ' +
        '(NO-SILENT-DISABLE: must be base64url characters with optional `=` padding).'
    );
  }
  return trimmed;
}

/**
 * Returns the public key NEW push enrollments should subscribe against.
 *
 * - During a rotation transition window: `VAPID_PUBLIC_KEY_NEW` is set,
 *   so new enrollments mint subscriptions whose provider-side endpoint
 *   URLs encode the NEW key. Those subscriptions survive past cutover.
 * - Outside a rotation window: `_NEW` is unset; falls back to the
 *   canonical `VAPID_PUBLIC_KEY` (same value `getVapidPublicKey()`
 *   returns) — call sites need no special-casing.
 *
 * Throws PushMisconfiguredError if neither `_NEW` nor canonical is set.
 *
 * Existing subscriptions continue using the canonical OLD key on the
 * send path (sendPushToSubscription reads `VAPID_PUBLIC_KEY` directly)
 * — do NOT call this from send-path code; the asymmetric semantic is
 * load-bearing.
 */
export function getVapidPublicKeyForNewEnrollments(env: VapidEnvSource = process.env): string {
  const newKey = getVapidPublicKeyNewOrNull(env);
  if (newKey !== null) return newKey;
  const canonical = env.VAPID_PUBLIC_KEY?.trim();
  if (!canonical || canonical.length === 0) {
    throw new PushMisconfiguredError('VAPID_PUBLIC_KEY is not set');
  }
  return canonical;
}

// ---------------------------------------------------------------------------
// Rate-limit budgets + caps + audit-action namespace + request-source enum
// ---------------------------------------------------------------------------

export const PUSH_ENROLL_VERIFY_MAX_PER_HOUR = 5;
export const PUSH_SIGNIN_VERIFY_MAX_PER_HOUR = 10;
export const PUSH_VERIFY_RATE_WINDOW_SECONDS = 60 * 60;

export const MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER = 5;

/**
 * MatchNumber upper bound (exclusive). 100 = numbers 0..99 (two digits) —
 * mirrors Microsoft Authenticator's UX. 3-of-100 collisions are vanishingly
 * unlikely + the CSPRNG generator below uses crypto.randomInt to avoid
 * Math.random predictability.
 */
export const PUSH_NUMBER_MATCH_RANGE_EXCLUSIVE = 100;
export const PUSH_NUMBER_MATCH_CHOICES_COUNT = 3;

export const PUSH_AUDIT_ACTIONS = {
  enroll_requested: 'user.two_factor_push.enroll_requested',
  enrolled: 'user.two_factor_push.enrolled',
  enroll_failed: 'user.two_factor_push.enroll_failed',
  /**
   * S107 — fired when the user taps the matching number on the test-push
   * round-trip at enrollment time. Distinct from `signin_verified` so the
   * GDPR audit-log trail separates "user proved their push setup works"
   * from "user signed in via push". Payload MUST exclude the matchNumber
   * and cookie value per KEY-MATERIAL-LOGGING FOOTGUN (S106) — log only
   * subscriptionId / userId / truncatedIp.
   */
  enrollment_test_challenge_sent: 'user.two_factor_push.enrollment_test_challenge_sent',
  enrollment_test_confirmed: 'user.two_factor_push.enrollment_test_confirmed',
  enrollment_test_mismatch: 'user.two_factor_push.enrollment_test_mismatch',
  signin_challenge_sent: 'user.two_factor_push.signin_challenge_sent',
  signin_verified: 'user.two_factor_push.signin_verified',
  signin_verify_mismatch: 'user.two_factor_push.signin_verify_mismatch',
  signin_verify_failed: 'user.two_factor_push.signin_verify_failed',
  disable_requested: 'user.two_factor_push.disable_requested',
  disabled: 'user.two_factor_push.disabled',
  subscription_expired: 'user.two_factor_push.subscription_expired',
} as const;

/**
 * Request-source enum for the push email-confirm flows. Cross-enum REJECT
 * guard in the cross-enum-reject test asserts disjointness with the admin-
 * side S88+S89+S93+S94+S100 enums + documents OVERLAP with S97 + S98 + S102
 * + S103 ('self_service' is shared across user-facing security surfaces).
 * 8th regulated regime.
 */
export const PUSH_REQUEST_SOURCES = ['self_service'] as const;
export type PushRequestSource = (typeof PUSH_REQUEST_SOURCES)[number];

// ---------------------------------------------------------------------------
// Typed errors
// ---------------------------------------------------------------------------

export class PushMisconfiguredError extends Error {
  override readonly name = 'PushMisconfiguredError';
  constructor(message: string) {
    super(`Push notifications are misconfigured: ${message}`);
  }
}

export class PushSubscriptionExpiredError extends Error {
  override readonly name = 'PushSubscriptionExpiredError';
  constructor(public readonly endpoint: string) {
    super('Push subscription is no longer valid (410 Gone from provider).');
  }
}

export class PushPayloadTooLargeError extends Error {
  override readonly name = 'PushPayloadTooLargeError';
  constructor(public readonly payloadBytes: number) {
    super(`Push payload exceeds 4KB limit (got ${payloadBytes} bytes).`);
  }
}

export class PushSendError extends Error {
  override readonly name = 'PushSendError';
  constructor(
    public readonly statusCode: number | undefined,
    public readonly providerBody: string | undefined
  ) {
    super(
      `Push provider rejected the send (status=${statusCode ?? 'unknown'}; body=${providerBody ?? 'unknown'}).`
    );
  }
}

export class PushMaxSubscriptionsError extends Error {
  override readonly name = 'PushMaxSubscriptionsError';
  constructor(public readonly maxAllowed: number) {
    super(
      `Max active push subscriptions reached (${maxAllowed}). ` +
        `Remove an existing subscription before enrolling another.`
    );
  }
}

// ---------------------------------------------------------------------------
// Payload constructors
// ---------------------------------------------------------------------------

export interface BuildPushPayloadOpts {
  title: string;
  body: string;
  /** URL to open when the user taps the notification. */
  url?: string;
  /** Notification tag (groups notifications). */
  tag?: string;
}

export interface BuildPushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

export function buildPushPayload(opts: BuildPushPayloadOpts): BuildPushPayload {
  return {
    title: opts.title,
    body: opts.body,
    ...(opts.url !== undefined ? { url: opts.url } : {}),
    ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
  };
}

/**
 * Discriminator kind for the number-matching payload. S107 — extends from
 * the single S105 `'number_matching'` (sign-in) to also include
 * `'enrollment_test'` (test-push at enrollment time). The SW switches on
 * this to decide which verify endpoint to POST to:
 *   - `'number_matching'`  → `/api/auth/push-verify`         (S105 sign-in)
 *   - `'enrollment_test'`  → `/api/auth/push-test-verify`    (S107 enroll-test)
 * The UX rendering shape is IDENTICAL across both kinds (3-button number-
 * matching tap). Codified UNKNOWN-SW-PAYLOAD-KIND-DROP FOOTGUN — the SW
 * MUST drop payloads with kinds outside this union rather than rendering
 * them as a fallback shape.
 */
export type NumberMatchingPayloadKind = 'number_matching' | 'enrollment_test';

export interface BuildNumberMatchingPayloadOpts {
  title: string;
  body: string;
  /** The number the user must tap to approve. */
  matchNumber: number;
  /** All 3 displayed choices (matchNumber + 2 decoys, in display order). */
  choices: number[];
  /** Server-side token used to correlate the SW POST back with the issued
   * challenge — NEVER include the matchNumber alone (the SW can't tell it
   * apart from the decoys; the server validates the {token, tappedNumber}
   * tuple). */
  challengeToken: string;
  /** Optional URL for "tap to view in browser" fallback. */
  url?: string;
  /** Discriminator (S107). Defaults to `'number_matching'` for back-compat
   *  with the S105 sign-in call site. Set to `'enrollment_test'` for the
   *  S107 test-push enrollment round-trip. */
  kind?: NumberMatchingPayloadKind;
}

export interface BuildNumberMatchingPayload extends BuildPushPayload {
  kind: NumberMatchingPayloadKind;
  matchNumber: number;
  choices: number[];
  challengeToken: string;
}

/**
 * Build the canonical number-matching payload sent to the SW. The SW renders
 * the 3 choice buttons; the user taps one; the SW POSTs {challengeToken,
 * tappedNumber} to /api/auth/push-verify. The server validates the tuple +
 * looks up the stored matchNumber by challengeToken.
 *
 * The matchNumber MUST also be present in the payload so the SW can show
 * the user "Tap [N] to approve" inline (mirrors Microsoft Authenticator's
 * "see the number, tap the matching number" UX). The decoys (other 2
 * choices) MUST also be present so the SW can render real 3-button UX.
 *
 * Security: the matchNumber appearing in the push payload IS observable by
 * the user's local OS / browser. That's NOT a vulnerability because the
 * matchNumber is single-use (one challenge → one matchNumber → one verify),
 * cryptographically random per challenge, and the verify endpoint validates
 * against the SERVER-STORED matchNumber (the payload value is rendered for
 * UX but not trusted on the wire). Codified NUMBER_MATCHING_SERVER_STORAGE
 * FOOTGUN — server-side matchNumber storage is the only validation path.
 */
export function buildNumberMatchingPayload(
  opts: BuildNumberMatchingPayloadOpts
): BuildNumberMatchingPayload {
  if (opts.choices.length !== PUSH_NUMBER_MATCH_CHOICES_COUNT) {
    throw new Error(
      `buildNumberMatchingPayload: choices must have exactly ${PUSH_NUMBER_MATCH_CHOICES_COUNT} entries (got ${opts.choices.length})`
    );
  }
  if (!opts.choices.includes(opts.matchNumber)) {
    throw new Error('buildNumberMatchingPayload: matchNumber must be one of the choices');
  }
  return {
    kind: opts.kind ?? 'number_matching',
    title: opts.title,
    body: opts.body,
    matchNumber: opts.matchNumber,
    choices: opts.choices,
    challengeToken: opts.challengeToken,
    ...(opts.url !== undefined ? { url: opts.url } : {}),
  };
}

// ---------------------------------------------------------------------------
// MatchNumber generator (CSPRNG)
// ---------------------------------------------------------------------------

export interface GenerateMatchNumberOpts {
  /** Optional crypto override for tests (defaults to Node `crypto`). */
  rng?: () => number;
}

export interface MatchNumberChallenge {
  /** The number the user must tap to approve (0..99). */
  matchNumber: number;
  /** The 3 displayed choices including matchNumber + 2 decoys (display order
   *  randomized). */
  choices: number[];
}

/**
 * Generate a fresh number-matching challenge: 1 matchNumber + 2 disjoint
 * decoys, shuffled into display order. Uses crypto.randomInt by default
 * to avoid Math.random predictability. The decoys are guaranteed disjoint
 * from the matchNumber AND from each other.
 */
export function generateMatchNumberChallenge(
  opts: GenerateMatchNumberOpts = {}
): MatchNumberChallenge {
  const rng = opts.rng ?? defaultRandomFraction;
  const pickInt = (): number => Math.floor(rng() * PUSH_NUMBER_MATCH_RANGE_EXCLUSIVE);
  const matchNumber = pickInt();
  const choicesSet = new Set<number>([matchNumber]);
  while (choicesSet.size < PUSH_NUMBER_MATCH_CHOICES_COUNT) {
    choicesSet.add(pickInt());
  }
  const arr = [...choicesSet];
  // Fisher-Yates shuffle for display order.
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  }
  return { matchNumber, choices: arr };
}

function defaultRandomFraction(): number {
  // Use Node crypto to avoid Math.random predictability. This module is
  // server-only at call sites (push send happens from Server Actions /
  // route handlers — never bundled into client code).
  // randomInt(min,max) is [min,max); convert to [0,1).
  return randomInt(0, 2 ** 30) / 2 ** 30;
}

// ---------------------------------------------------------------------------
// Send — happy + discriminated failure outcomes
// ---------------------------------------------------------------------------

export interface SendPushToSubscriptionOpts {
  subscription: {
    endpoint: string;
    /** Base64URL-encoded p256dh key per the web-push library API. Callers
     * with raw bytes (from the DB) must base64url-encode at the boundary;
     * the helper here normalizes to the wire format. */
    p256dhBase64Url: string;
    /** Base64URL-encoded auth secret. */
    authBase64Url: string;
  };
  payload: BuildPushPayload | BuildNumberMatchingPayload;
  /** Optional TTL in seconds (push provider may queue if device offline). */
  ttlSeconds?: number;
  /** Optional urgency (high for sign-in challenges; default is normal). */
  urgency?: 'very-low' | 'low' | 'normal' | 'high';
  /** Optional env override for tests. */
  env?: Record<string, string | undefined>;
}

export type SendPushOutcome =
  | { ok: true; statusCode: number }
  | { ok: false; kind: 'subscription_expired'; statusCode: 404 | 410 }
  | { ok: false; kind: 'payload_too_large'; statusCode: 413 }
  | { ok: false; kind: 'rate_limited'; statusCode: 429; retryAfterSeconds?: number }
  | { ok: false; kind: 'server_error'; statusCode: number; body?: string }
  | { ok: false; kind: 'misconfigured'; reason: string };

/**
 * Send a push payload to a single subscription. Discriminated outcome covers
 * the canonical Web Push failure modes:
 *
 *   - 404 / 410 → subscription_expired (caller MUST soft-delete the row)
 *   - 413       → payload_too_large    (defensive — guard caller-side too)
 *   - 429       → rate_limited         (push provider throttling; backoff)
 *   - 5xx       → server_error         (transient; retry-able)
 *
 * Codified PUSH-SEND-RECOVERY rules:
 *   - subscription_expired: do NOT retry. Soft-delete row + audit row.
 *   - payload_too_large:    do NOT retry. Bug; truncate payload upstream.
 *   - rate_limited:         retry after retryAfterSeconds (push providers
 *                            include Retry-After header).
 *   - server_error:         retry with exponential backoff. Push providers
 *                            recover quickly.
 *
 * Never throws on the happy path; never throws for the canonical failures.
 * Only throws PushMisconfiguredError (VAPID env missing) — caller wraps.
 */
export async function sendPushToSubscription(
  opts: SendPushToSubscriptionOpts
): Promise<SendPushOutcome> {
  // VAPID config — env reads happen here so tests can override per-call.
  const envSource = opts.env ?? process.env;
  const publicKey = envSource.VAPID_PUBLIC_KEY;
  const privateKey = envSource.VAPID_PRIVATE_KEY;
  const subject =
    envSource.VAPID_SUBJECT && envSource.VAPID_SUBJECT.trim().length > 0
      ? envSource.VAPID_SUBJECT.trim()
      : 'mailto:support@example.com';

  if (!publicKey || !privateKey) {
    return {
      ok: false,
      kind: 'misconfigured',
      reason: !publicKey ? 'VAPID_PUBLIC_KEY not set' : 'VAPID_PRIVATE_KEY not set',
    };
  }

  webpush.setVapidDetails(subject, publicKey, privateKey);

  const subscription: PushSubscription = {
    endpoint: opts.subscription.endpoint,
    keys: {
      p256dh: opts.subscription.p256dhBase64Url,
      auth: opts.subscription.authBase64Url,
    },
  };

  const body = JSON.stringify(opts.payload);
  const byteLength = Buffer.byteLength(body, 'utf8');
  if (byteLength > 4096) {
    return { ok: false, kind: 'payload_too_large', statusCode: 413 };
  }

  const requestOpts: RequestOptions = {
    TTL: opts.ttlSeconds ?? 60,
    ...(opts.urgency !== undefined ? { urgency: opts.urgency } : {}),
  };

  try {
    const result = await webpush.sendNotification(subscription, body, requestOpts);
    return { ok: true, statusCode: result.statusCode };
  } catch (err) {
    return interpretSendError(err);
  }
}

function interpretSendError(err: unknown): SendPushOutcome {
  if (!err || typeof err !== 'object') {
    return { ok: false, kind: 'server_error', statusCode: 0 };
  }
  const e = err as { statusCode?: number; body?: string; headers?: Record<string, string> };
  const statusCode = typeof e.statusCode === 'number' ? e.statusCode : 0;
  const body = typeof e.body === 'string' ? e.body : undefined;

  if (statusCode === 404 || statusCode === 410) {
    return { ok: false, kind: 'subscription_expired', statusCode: statusCode as 404 | 410 };
  }
  if (statusCode === 413) {
    return { ok: false, kind: 'payload_too_large', statusCode: 413 };
  }
  if (statusCode === 429) {
    const retryAfter = e.headers?.['retry-after'];
    const retryAfterSeconds = retryAfter !== undefined ? Number(retryAfter) : undefined;
    return {
      ok: false,
      kind: 'rate_limited',
      statusCode: 429,
      ...(retryAfterSeconds && Number.isFinite(retryAfterSeconds) ? { retryAfterSeconds } : {}),
    };
  }
  return {
    ok: false,
    kind: 'server_error',
    statusCode,
    ...(body !== undefined ? { body } : {}),
  };
}

// ---------------------------------------------------------------------------
// VAPID key generation (for runbook docs only; actual prod keys generated
// via `npx web-push generate-vapid-keys` once + stored in env). Re-exported
// for the runbook-test that asserts the generator returns a usable key pair.
// ---------------------------------------------------------------------------

export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
}

export function generateVapidKeys(): VapidKeyPair {
  return webpush.generateVAPIDKeys();
}

// ---------------------------------------------------------------------------
// Key-byte boundary helpers (DB BLOB <-> web-push base64url)
// ---------------------------------------------------------------------------

/**
 * Encode raw bytes (from the DB BLOB column) as base64url for the web-push
 * library's subscription.keys.{p256dh,auth} fields. Mirrors the boundary
 * shape used at the trusted-device cookie boundary.
 */
export function bytesToBase64Url(bytes: Uint8Array | Buffer): string {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Decode a base64url string (from the browser's PushSubscription.toJSON()
 * keys) to raw bytes for storage in the BLOB column.
 */
export function base64UrlToBytes(b64url: string): Buffer {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}
