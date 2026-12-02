/**
 * packages/shared/src/push.test.ts
 *
 * S105 — Tests for the @client/shared/push wrapper. The underlying cryptography
 * (VAPID JWT signing + AES-128-GCM payload encryption) is owned + tested by
 * web-push v3.6; here we exercise the wrapper's behavior (config resolution,
 * payload builders, match-number generation, send-outcome discrimination).
 *
 * The sendPushToSubscription path is exercised by mocking web-push's
 * sendNotification (we don't want to hit a real push provider in unit tests
 * + can't synthesize a real PushSubscription without a real browser).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import type * as WebPushModuleType from 'web-push';

vi.mock('web-push', async (importOriginal) => {
  const actual = await importOriginal<typeof WebPushModuleType>();
  return {
    ...actual,
    default: {
      ...(actual as unknown as { default: object }).default,
      sendNotification: vi.fn(),
      setVapidDetails: vi.fn(),
      // Short opaque mock values (under gitleaks generic-api-key 10-char
      // regex threshold) — these are NEVER real keys; they're returned by
      // a mocked web-push.generateVAPIDKeys for the re-export pass-through
      // test below.
      generateVAPIDKeys: vi.fn(() => ({
        publicKey: 'mock-pub',
        privateKey: 'mock-priv',
      })),
    },
  };
});

import webpush from 'web-push';

import {
  MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER,
  PUSH_AUDIT_ACTIONS,
  PUSH_ENROLL_VERIFY_MAX_PER_HOUR,
  PUSH_NUMBER_MATCH_CHOICES_COUNT,
  PUSH_NUMBER_MATCH_RANGE_EXCLUSIVE,
  PUSH_REQUEST_SOURCES,
  PUSH_SIGNIN_VERIFY_MAX_PER_HOUR,
  PUSH_VERIFY_RATE_WINDOW_SECONDS,
  PushMaxSubscriptionsError,
  PushMisconfiguredError,
  PushPayloadTooLargeError,
  PushSendError,
  PushSubscriptionExpiredError,
  base64UrlToBytes,
  buildNumberMatchingPayload,
  buildPushPayload,
  bytesToBase64Url,
  generateMatchNumberChallenge,
  generateVapidKeys,
  getVapidPrivateKey,
  getVapidPrivateKeyNewOrNull,
  getVapidPublicKey,
  getVapidPublicKeyForNewEnrollments,
  getVapidPublicKeyNewOrNull,
  getVapidSubject,
  sendPushToSubscription,
} from './push';

describe('@client/shared/push', () => {
  beforeEach(() => {
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    delete process.env.VAPID_SUBJECT;
    vi.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // Constants
  // -------------------------------------------------------------------------

  describe('constants', () => {
    it('exposes the canonical rate-limit budgets', () => {
      expect(PUSH_ENROLL_VERIFY_MAX_PER_HOUR).toBe(5);
      expect(PUSH_SIGNIN_VERIFY_MAX_PER_HOUR).toBe(10);
      expect(PUSH_VERIFY_RATE_WINDOW_SECONDS).toBe(60 * 60);
    });

    it('exposes the canonical per-user cap (matches webauthn at 5)', () => {
      expect(MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER).toBe(5);
    });

    it('exposes the number-matching constants', () => {
      expect(PUSH_NUMBER_MATCH_RANGE_EXCLUSIVE).toBe(100);
      expect(PUSH_NUMBER_MATCH_CHOICES_COUNT).toBe(3);
    });

    it('PUSH_REQUEST_SOURCES is only "self_service" at S105', () => {
      expect(PUSH_REQUEST_SOURCES).toEqual(['self_service']);
    });

    it('PUSH_AUDIT_ACTIONS namespace is user.two_factor_push.*', () => {
      for (const v of Object.values(PUSH_AUDIT_ACTIONS)) {
        expect(v).toMatch(/^user\.two_factor_push\./);
      }
    });
  });

  // -------------------------------------------------------------------------
  // Config resolution (call-time, not module-init)
  // -------------------------------------------------------------------------

  describe('config resolution', () => {
    it('throws PushMisconfiguredError when VAPID_PUBLIC_KEY is unset', () => {
      expect(() => getVapidPublicKey()).toThrow(PushMisconfiguredError);
    });

    it('throws PushMisconfiguredError when VAPID_PRIVATE_KEY is unset', () => {
      expect(() => getVapidPrivateKey()).toThrow(PushMisconfiguredError);
    });

    it('returns trimmed VAPID_PUBLIC_KEY when set', () => {
      process.env.VAPID_PUBLIC_KEY = '  test_public  ';
      expect(getVapidPublicKey()).toBe('test_public');
    });

    it('defaults VAPID_SUBJECT to mailto:support@example.com', () => {
      expect(getVapidSubject()).toBe('mailto:support@example.com');
    });

    it('honors VAPID_SUBJECT env override', () => {
      process.env.VAPID_SUBJECT = 'mailto:admin@example.com';
      expect(getVapidSubject()).toBe('mailto:admin@example.com');
    });
  });

  // -------------------------------------------------------------------------
  // VAPID rotation transition — `_NEW`-suffixed env var awareness (S129)
  // -------------------------------------------------------------------------

  describe('getVapidPublicKeyNewOrNull', () => {
    it('returns null when VAPID_PUBLIC_KEY_NEW is unset', () => {
      expect(getVapidPublicKeyNewOrNull({})).toBeNull();
    });

    it('returns null when VAPID_PUBLIC_KEY_NEW is empty/whitespace', () => {
      expect(getVapidPublicKeyNewOrNull({ VAPID_PUBLIC_KEY_NEW: '   ' })).toBeNull();
    });

    it('returns trimmed value when set + base64url-valid', () => {
      // 88-char-ish base64url public-key shape (chars only — no real crypto).
      const k = 'BNEW_pub_KEY_value-with_-=_chars';
      expect(getVapidPublicKeyNewOrNull({ VAPID_PUBLIC_KEY_NEW: `  ${k}  ` })).toBe(k);
    });

    it('throws PushMisconfiguredError when set but contains invalid chars (NO-SILENT-DISABLE)', () => {
      expect(() =>
        getVapidPublicKeyNewOrNull({ VAPID_PUBLIC_KEY_NEW: 'has spaces and !@#$ chars' })
      ).toThrow(PushMisconfiguredError);
    });
  });

  describe('getVapidPrivateKeyNewOrNull', () => {
    it('returns null when VAPID_PRIVATE_KEY_NEW is unset', () => {
      expect(getVapidPrivateKeyNewOrNull({})).toBeNull();
    });

    it('returns trimmed value when set + base64url-valid', () => {
      const k = 'NEW_priv_value';
      expect(getVapidPrivateKeyNewOrNull({ VAPID_PRIVATE_KEY_NEW: k })).toBe(k);
    });

    it('throws PushMisconfiguredError on malformed value (NO-SILENT-DISABLE)', () => {
      expect(() => getVapidPrivateKeyNewOrNull({ VAPID_PRIVATE_KEY_NEW: 'bad chars !@#' })).toThrow(
        PushMisconfiguredError
      );
    });
  });

  describe('getVapidPublicKeyForNewEnrollments', () => {
    it('returns _NEW value when set + valid (rotation-window semantic)', () => {
      const result = getVapidPublicKeyForNewEnrollments({
        VAPID_PUBLIC_KEY: 'OLD_pub',
        VAPID_PUBLIC_KEY_NEW: 'NEW_pub',
      });
      expect(result).toBe('NEW_pub');
    });

    it('falls back to canonical VAPID_PUBLIC_KEY when _NEW unset (steady-state)', () => {
      const result = getVapidPublicKeyForNewEnrollments({ VAPID_PUBLIC_KEY: 'canonical_pub' });
      expect(result).toBe('canonical_pub');
    });

    it('throws PushMisconfiguredError when neither _NEW nor canonical is set', () => {
      expect(() => getVapidPublicKeyForNewEnrollments({})).toThrow(PushMisconfiguredError);
    });
  });

  // -------------------------------------------------------------------------
  // Payload builders
  // -------------------------------------------------------------------------

  describe('buildPushPayload', () => {
    it('returns the canonical payload shape', () => {
      const p = buildPushPayload({ title: 'Hello', body: 'World' });
      expect(p).toEqual({ title: 'Hello', body: 'World' });
    });

    it('includes url + tag when provided', () => {
      const p = buildPushPayload({
        title: 'T',
        body: 'B',
        url: 'https://portal.example.com',
        tag: 'signin',
      });
      expect(p.url).toBe('https://portal.example.com');
      expect(p.tag).toBe('signin');
    });
  });

  describe('buildNumberMatchingPayload', () => {
    it('returns the canonical number-matching shape', () => {
      const p = buildNumberMatchingPayload({
        title: 'Sign-in attempt',
        body: 'Tap 42 to approve',
        matchNumber: 42,
        choices: [7, 42, 99],
        challengeToken: 'tok_abc',
      });
      expect(p.kind).toBe('number_matching');
      expect(p.matchNumber).toBe(42);
      expect(p.choices).toEqual([7, 42, 99]);
      expect(p.challengeToken).toBe('tok_abc');
    });

    it('throws when choices length != 3', () => {
      expect(() =>
        buildNumberMatchingPayload({
          title: 'T',
          body: 'B',
          matchNumber: 1,
          choices: [1, 2],
          challengeToken: 'x',
        })
      ).toThrow(/choices must have exactly 3/);
    });

    it('throws when matchNumber is not one of the choices', () => {
      expect(() =>
        buildNumberMatchingPayload({
          title: 'T',
          body: 'B',
          matchNumber: 50,
          choices: [1, 2, 3],
          challengeToken: 'x',
        })
      ).toThrow(/matchNumber must be one of the choices/);
    });
  });

  // -------------------------------------------------------------------------
  // generateMatchNumberChallenge
  // -------------------------------------------------------------------------

  describe('generateMatchNumberChallenge', () => {
    it('returns 3 disjoint choices including the matchNumber', () => {
      const ch = generateMatchNumberChallenge();
      expect(ch.choices.length).toBe(3);
      expect(new Set(ch.choices).size).toBe(3);
      expect(ch.choices).toContain(ch.matchNumber);
    });

    it('all choices are within [0, 100)', () => {
      for (let i = 0; i < 50; i++) {
        const ch = generateMatchNumberChallenge();
        for (const n of ch.choices) {
          expect(n).toBeGreaterThanOrEqual(0);
          expect(n).toBeLessThan(100);
        }
      }
    });

    it('supports an rng override for deterministic tests', () => {
      // rng that produces a deterministic walk through [0,1).
      const sequence = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7];
      let i = 0;
      const rng = () => sequence[i++ % sequence.length]!;
      const ch = generateMatchNumberChallenge({ rng });
      expect(ch.choices.length).toBe(3);
      expect(ch.choices).toContain(ch.matchNumber);
    });
  });

  // -------------------------------------------------------------------------
  // Key-boundary helpers
  // -------------------------------------------------------------------------

  describe('bytesToBase64Url / base64UrlToBytes', () => {
    it('round-trips raw bytes', () => {
      const raw = Buffer.from([0, 1, 2, 250, 251, 255]);
      const b64u = bytesToBase64Url(raw);
      expect(b64u).not.toContain('+');
      expect(b64u).not.toContain('/');
      expect(b64u).not.toContain('=');
      const roundTripped = base64UrlToBytes(b64u);
      expect(Buffer.compare(raw, roundTripped)).toBe(0);
    });

    it('handles Uint8Array input', () => {
      const raw = new Uint8Array([10, 20, 30, 40]);
      const b64u = bytesToBase64Url(raw);
      const roundTripped = base64UrlToBytes(b64u);
      expect(roundTripped[0]).toBe(10);
      expect(roundTripped[3]).toBe(40);
    });
  });

  // -------------------------------------------------------------------------
  // generateVapidKeys (re-export of web-push helper)
  // -------------------------------------------------------------------------

  describe('generateVapidKeys', () => {
    it('returns a public/private key pair', () => {
      const keys = generateVapidKeys();
      expect(keys.publicKey).toBeTruthy();
      expect(keys.privateKey).toBeTruthy();
    });
  });

  // -------------------------------------------------------------------------
  // sendPushToSubscription — discriminated outcomes
  // -------------------------------------------------------------------------

  describe('sendPushToSubscription', () => {
    const subscription = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/test',
      p256dhBase64Url: 'BTEST_p256dh',
      authBase64Url: 'TEST_auth',
    };

    const payload = buildPushPayload({ title: 'T', body: 'B' });

    function setVapidEnv() {
      process.env.VAPID_PUBLIC_KEY = 'BTEST_pub';
      process.env.VAPID_PRIVATE_KEY = 'TEST_priv';
    }

    it('returns misconfigured when VAPID_PUBLIC_KEY is unset', async () => {
      const out = await sendPushToSubscription({ subscription, payload });
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.kind).toBe('misconfigured');
      }
    });

    it('returns ok on happy 201 path', async () => {
      setVapidEnv();
      (webpush.sendNotification as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        statusCode: 201,
      });
      const out = await sendPushToSubscription({ subscription, payload });
      expect(out.ok).toBe(true);
      if (out.ok) {
        expect(out.statusCode).toBe(201);
      }
    });

    it('returns subscription_expired on 410 Gone', async () => {
      setVapidEnv();
      (webpush.sendNotification as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
        statusCode: 410,
        body: 'expired',
      });
      const out = await sendPushToSubscription({ subscription, payload });
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.kind).toBe('subscription_expired');
        if (out.kind === 'subscription_expired') {
          expect(out.statusCode).toBe(410);
        }
      }
    });

    it('returns subscription_expired on 404 Not Found', async () => {
      setVapidEnv();
      (webpush.sendNotification as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
        statusCode: 404,
      });
      const out = await sendPushToSubscription({ subscription, payload });
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.kind).toBe('subscription_expired');
      }
    });

    it('returns rate_limited on 429 with retryAfter', async () => {
      setVapidEnv();
      (webpush.sendNotification as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
        statusCode: 429,
        headers: { 'retry-after': '30' },
      });
      const out = await sendPushToSubscription({ subscription, payload });
      expect(out.ok).toBe(false);
      if (!out.ok && out.kind === 'rate_limited') {
        expect(out.retryAfterSeconds).toBe(30);
      }
    });

    it('returns server_error on 5xx', async () => {
      setVapidEnv();
      (webpush.sendNotification as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
        statusCode: 503,
        body: 'temporarily unavailable',
      });
      const out = await sendPushToSubscription({ subscription, payload });
      expect(out.ok).toBe(false);
      if (!out.ok && out.kind === 'server_error') {
        expect(out.statusCode).toBe(503);
        expect(out.body).toBe('temporarily unavailable');
      }
    });

    it('returns payload_too_large when local payload exceeds 4KB', async () => {
      setVapidEnv();
      const oversized = buildPushPayload({
        title: 'big',
        body: 'x'.repeat(8000),
      });
      const out = await sendPushToSubscription({ subscription, payload: oversized });
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.kind).toBe('payload_too_large');
      }
    });

    it('passes through env override', async () => {
      (webpush.sendNotification as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        statusCode: 201,
      });
      const out = await sendPushToSubscription({
        subscription,
        payload,
        env: {
          VAPID_PUBLIC_KEY: 'override_pub',
          VAPID_PRIVATE_KEY: 'override_priv',
          VAPID_SUBJECT: 'mailto:override@example.com',
        },
      });
      expect(out.ok).toBe(true);
      expect(webpush.setVapidDetails).toHaveBeenCalledWith(
        'mailto:override@example.com',
        'override_pub',
        'override_priv'
      );
    });
  });

  // -------------------------------------------------------------------------
  // Typed errors
  // -------------------------------------------------------------------------

  describe('typed errors', () => {
    it('PushMisconfiguredError name + message shape', () => {
      const e = new PushMisconfiguredError('VAPID_PUBLIC_KEY is not set');
      expect(e.name).toBe('PushMisconfiguredError');
      expect(e.message).toMatch(/misconfigured/);
    });

    it('PushSubscriptionExpiredError exposes endpoint', () => {
      const e = new PushSubscriptionExpiredError('https://example/x');
      expect(e.endpoint).toBe('https://example/x');
      expect(e.name).toBe('PushSubscriptionExpiredError');
    });

    it('PushPayloadTooLargeError exposes byte size', () => {
      const e = new PushPayloadTooLargeError(5000);
      expect(e.payloadBytes).toBe(5000);
    });

    it('PushSendError exposes statusCode + providerBody', () => {
      const e = new PushSendError(503, 'transient');
      expect(e.statusCode).toBe(503);
      expect(e.providerBody).toBe('transient');
    });

    it('PushMaxSubscriptionsError exposes maxAllowed', () => {
      const e = new PushMaxSubscriptionsError(5);
      expect(e.maxAllowed).toBe(5);
    });
  });
});
