/**
 * apps/web/lib/trust-device-cookie.test.ts
 *
 * S103 — Tests for the edge-runtime-safe HMAC sign + verify cookie helpers.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import {
  signTrustDeviceCookieValue,
  verifyTrustDeviceCookieValue,
  TRUST_DEVICE_COOKIE_MAX_AGE_SECONDS,
  TRUST_DEVICE_APPLIED_MARKER_COOKIE_NAME,
} from './trust-device-cookie';

const ORIGINAL_AUTH_SECRET = process.env.AUTH_SECRET;

beforeEach(() => {
  process.env.AUTH_SECRET = 'test-secret-do-not-use-in-prod-32-bytes-min-x';
});

afterEach(() => {
  if (ORIGINAL_AUTH_SECRET === undefined) {
    delete process.env.AUTH_SECRET;
  } else {
    process.env.AUTH_SECRET = ORIGINAL_AUTH_SECRET;
  }
});

describe('trust-device-cookie — constants', () => {
  it('TRUST_DEVICE_COOKIE_MAX_AGE_SECONDS is 30 days', () => {
    expect(TRUST_DEVICE_COOKIE_MAX_AGE_SECONDS).toBe(30 * 24 * 60 * 60);
  });

  it('marker cookie name is portal_trust_applied', () => {
    expect(TRUST_DEVICE_APPLIED_MARKER_COOKIE_NAME).toBe('portal_trust_applied');
  });
});

describe('signTrustDeviceCookieValue / verifyTrustDeviceCookieValue roundtrip', () => {
  it('roundtrip: sign then verify returns the original plaintext', async () => {
    const plaintext = 'abc123_test_plaintext_token';
    const signed = await signTrustDeviceCookieValue(plaintext);
    const verify = await verifyTrustDeviceCookieValue(signed);
    expect(verify.ok).toBe(true);
    if (!verify.ok) return;
    expect(verify.plaintext).toBe(plaintext);
  });

  it('signed value shape is `<plaintext>.<sig>`', async () => {
    const signed = await signTrustDeviceCookieValue('payload');
    expect(signed.startsWith('payload.')).toBe(true);
    const sig = signed.slice('payload.'.length);
    // base64url alphabet only
    expect(sig).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('different plaintexts produce different signatures', async () => {
    const a = await signTrustDeviceCookieValue('plain-a');
    const b = await signTrustDeviceCookieValue('plain-b');
    expect(a).not.toBe(b);
  });
});

describe('verifyTrustDeviceCookieValue — failure modes', () => {
  it('null/empty input → invalid_shape', async () => {
    expect((await verifyTrustDeviceCookieValue(null)).ok).toBe(false);
    expect((await verifyTrustDeviceCookieValue('')).ok).toBe(false);
    expect((await verifyTrustDeviceCookieValue(undefined)).ok).toBe(false);
  });

  it('missing dot separator → invalid_shape', async () => {
    const result = await verifyTrustDeviceCookieValue('nodotseparator');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('invalid_shape');
  });

  it('leading-dot or trailing-dot → invalid_shape', async () => {
    const r1 = await verifyTrustDeviceCookieValue('.sig');
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toBe('invalid_shape');
    const r2 = await verifyTrustDeviceCookieValue('plain.');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe('invalid_shape');
  });

  it('forged HMAC → invalid_hmac', async () => {
    const signed = await signTrustDeviceCookieValue('plaintext');
    // Replace the sig with a random base64url string of the same length
    const dot = signed.lastIndexOf('.');
    const sig = signed.slice(dot + 1);
    const forged = signed.slice(0, dot + 1) + 'A'.repeat(sig.length);
    const result = await verifyTrustDeviceCookieValue(forged);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('invalid_hmac');
  });

  it('AUTH_SECRET rotation invalidates pre-rotation cookies', async () => {
    const signed = await signTrustDeviceCookieValue('plaintext');
    process.env.AUTH_SECRET = 'rotated-secret-different-from-original';
    const result = await verifyTrustDeviceCookieValue(signed);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('invalid_hmac');
  });

  it('AUTH_SECRET missing → no_secret', async () => {
    delete process.env.AUTH_SECRET;
    const result = await verifyTrustDeviceCookieValue('plain.sig');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('no_secret');
  });
});
