/**
 * packages/shared/src/trusted-device.test.ts
 *
 * S103 — Tests for the @client/shared/trusted-device module. Covers
 * constants, the parseUserAgentLabel deterministic mapper, and the
 * thin-delegate token primitives (parity asserted against the canonical
 * @client/shared/crypto layer).
 */

import { describe, it, expect } from 'vitest';

import { computeTokenExpiry, generateToken, hashToken, DEFAULT_TOKEN_BYTE_LENGTH } from './crypto';

import {
  TRUSTED_DEVICE_DEFAULT_TTL_DAYS,
  MAX_ACTIVE_TRUSTED_DEVICES_PER_USER,
  TRUSTED_DEVICE_COOKIE_NAME,
  TRUSTED_DEVICE_COOKIE_SAME_SITE,
  TRUSTED_DEVICE_UNTRUST_REQUEST_MAX_PER_HOUR,
  TRUSTED_DEVICE_UNTRUST_REQUEST_WINDOW_SECONDS,
  TRUSTED_DEVICE_AUDIT_ACTIONS,
  TRUSTED_DEVICE_REQUEST_SOURCES,
  TRUSTED_DEVICE_TOKEN_KINDS,
  TRUSTED_DEVICE_MINT_FACTORS,
  TrustedDeviceMaxActiveError,
  TrustedDeviceCookieReplayError,
  generateTrustedDeviceToken,
  hashTrustedDeviceToken,
  computeTrustedDeviceExpiry,
  buildTrustedDeviceUntrustConfirmLink,
  buildTrustedDeviceUntrustAllConfirmLink,
  parseUserAgentLabel,
} from './trusted-device';

describe('@client/shared/trusted-device — constants', () => {
  it('TTL_DAYS is 30 (Q1 sign-off)', () => {
    expect(TRUSTED_DEVICE_DEFAULT_TTL_DAYS).toBe(30);
  });

  it('MAX_ACTIVE per user is 10 (Q3 sign-off)', () => {
    expect(MAX_ACTIVE_TRUSTED_DEVICES_PER_USER).toBe(10);
  });

  it('cookie name is portal_trusted_device (DO-NOT-CHANGE footgun)', () => {
    expect(TRUSTED_DEVICE_COOKIE_NAME).toBe('portal_trusted_device');
  });

  it('cookie SameSite is "lax" (Q2 sign-off; survives cross-site nav)', () => {
    expect(TRUSTED_DEVICE_COOKIE_SAME_SITE).toBe('lax');
  });

  it('untrust request rate budget is 5 per hour (matches S97 force-reauth cadence)', () => {
    expect(TRUSTED_DEVICE_UNTRUST_REQUEST_MAX_PER_HOUR).toBe(5);
    expect(TRUSTED_DEVICE_UNTRUST_REQUEST_WINDOW_SECONDS).toBe(3600);
  });
});

describe('@client/shared/trusted-device — enums + audit-actions', () => {
  it('TRUSTED_DEVICE_AUDIT_ACTIONS all live under user.trusted_device.* namespace', () => {
    for (const action of Object.values(TRUSTED_DEVICE_AUDIT_ACTIONS)) {
      expect(action).toMatch(/^user\.trusted_device\./);
    }
  });

  it('TRUSTED_DEVICE_AUDIT_ACTIONS includes the LOAD-BEARING cookie_replay_detected', () => {
    expect(TRUSTED_DEVICE_AUDIT_ACTIONS.cookie_replay_detected).toBe(
      'user.trusted_device.cookie_replay_detected'
    );
  });

  it('TRUSTED_DEVICE_REQUEST_SOURCES = self_service only (8th regulated regime)', () => {
    expect(TRUSTED_DEVICE_REQUEST_SOURCES).toEqual(['self_service']);
  });

  it('TRUSTED_DEVICE_TOKEN_KINDS covers per-device + untrust-all (sync with SQL ENUM)', () => {
    expect(TRUSTED_DEVICE_TOKEN_KINDS).toEqual([
      'trusted_device_untrust',
      'trusted_device_untrust_all',
    ]);
  });

  it('TRUSTED_DEVICE_MINT_FACTORS covers totp + webauthn + recovery_code + email_otp', () => {
    // email_otp added at S112 with the 5th class member (email-OTP 2FA).
    expect(TRUSTED_DEVICE_MINT_FACTORS).toEqual(['totp', 'webauthn', 'recovery_code', 'email_otp']);
  });
});

describe('@client/shared/trusted-device — typed errors', () => {
  it('TrustedDeviceMaxActiveError carries the cap value', () => {
    const e = new TrustedDeviceMaxActiveError(10);
    expect(e.name).toBe('TrustedDeviceMaxActiveError');
    expect(e.maxAllowed).toBe(10);
    expect(e.message).toContain('10');
  });

  it('TrustedDeviceCookieReplayError carries discriminated reasons', () => {
    for (const reason of [
      'soft_deleted',
      'expired',
      'not_found',
      'cross_user',
      'hmac_invalid',
    ] as const) {
      const e = new TrustedDeviceCookieReplayError(reason);
      expect(e.name).toBe('TrustedDeviceCookieReplayError');
      expect(e.reason).toBe(reason);
      expect(e.message).toContain(reason);
    }
  });
});

describe('@client/shared/trusted-device — token primitives (parity with crypto.ts)', () => {
  it('generateTrustedDeviceToken returns 32-byte plaintext + SHA-256 hex hash (delegate parity)', () => {
    const t = generateTrustedDeviceToken();
    expect(typeof t.plaintext).toBe('string');
    expect(typeof t.hash).toBe('string');
    expect(t.hash).toHaveLength(64);
    expect(t.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(t.hash).toBe(hashToken(t.plaintext));
  });

  it('hashTrustedDeviceToken is byte-for-byte identical to crypto.hashToken', () => {
    const sample = generateToken(DEFAULT_TOKEN_BYTE_LENGTH).plaintext;
    expect(hashTrustedDeviceToken(sample)).toBe(hashToken(sample));
  });

  it('computeTrustedDeviceExpiry adds 30 days to issuedAt', () => {
    const issuedAt = new Date('2026-05-18T00:00:00Z');
    const expected = computeTokenExpiry(issuedAt, 30);
    expect(computeTrustedDeviceExpiry(issuedAt).getTime()).toBe(expected.getTime());
  });
});

describe('@client/shared/trusted-device — confirm-link builders', () => {
  it('buildTrustedDeviceUntrustConfirmLink embeds deviceId + token', () => {
    const link = buildTrustedDeviceUntrustConfirmLink('abc123', 42);
    expect(link).toContain('/trusted-devices/42/confirm');
    expect(link).toContain('token=abc123');
  });

  it('buildTrustedDeviceUntrustConfirmLink honours base-url override', () => {
    const link = buildTrustedDeviceUntrustConfirmLink(
      'abc123',
      99,
      'https://staging.example.com/path'
    );
    expect(link).toContain('https://staging.example.com/path/99/confirm');
  });

  it('buildTrustedDeviceUntrustAllConfirmLink embeds untrust-all + token', () => {
    const link = buildTrustedDeviceUntrustAllConfirmLink('xyz789');
    expect(link).toContain('/trusted-devices/untrust-all/confirm');
    expect(link).toContain('token=xyz789');
  });
});

describe('@client/shared/trusted-device — parseUserAgentLabel', () => {
  it('returns "Unknown browser" for null/empty/non-string inputs', () => {
    expect(parseUserAgentLabel(null)).toBe('Unknown browser');
    expect(parseUserAgentLabel(undefined)).toBe('Unknown browser');
    expect(parseUserAgentLabel('')).toBe('Unknown browser');
  });

  it('recognises Chrome on macOS', () => {
    const ua =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
    expect(parseUserAgentLabel(ua)).toBe('Chrome on macOS');
  });

  it('recognises Chrome on Windows', () => {
    const ua =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
    expect(parseUserAgentLabel(ua)).toBe('Chrome on Windows');
  });

  it('recognises Chrome on Linux', () => {
    const ua =
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
    expect(parseUserAgentLabel(ua)).toBe('Chrome on Linux');
  });

  it('recognises Chrome on Android', () => {
    const ua =
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
    expect(parseUserAgentLabel(ua)).toBe('Chrome on Android');
  });

  it('recognises Safari on macOS (Version/ token required)', () => {
    const ua =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
    expect(parseUserAgentLabel(ua)).toBe('Safari on macOS');
  });

  it('recognises Safari on iOS', () => {
    const ua =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
    expect(parseUserAgentLabel(ua)).toBe('Safari on iOS');
  });

  it('recognises Firefox on Linux', () => {
    const ua = 'Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0';
    expect(parseUserAgentLabel(ua)).toBe('Firefox on Linux');
  });

  it('recognises Edge on Windows (detected before Chrome)', () => {
    const ua =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0';
    expect(parseUserAgentLabel(ua)).toBe('Edge on Windows');
  });

  it('recognises Opera on macOS (detected before Chrome)', () => {
    const ua =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 OPR/106.0.0.0';
    expect(parseUserAgentLabel(ua)).toBe('Opera on macOS');
  });

  it('falls back to browser-only label when OS is unknown', () => {
    const ua = 'Mozilla/5.0 (SomeFutureOS/1.0) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36';
    expect(parseUserAgentLabel(ua)).toBe('Chrome');
  });

  it('returns "Unknown browser" for non-matching UAs', () => {
    expect(parseUserAgentLabel('curl/8.0.0')).toBe('Unknown browser');
    expect(parseUserAgentLabel('Mozilla/5.0 GoogleBot')).toBe('Unknown browser');
  });
});
