/**
 * packages/shared/src/account-security-tokens.test.ts
 *
 * S97 — surface-specific account-security token primitives unit tests.
 * Validates the thin delegates over @client/shared/crypto plus the
 * surface-specific constants (kind enum, source enum, base URL, expiry
 * hours, rate-limit thresholds).
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  ACCOUNT_SECURITY_TOKEN_BYTE_LENGTH,
  ACCOUNT_SECURITY_TOKEN_EXPIRY_HOURS,
  ACCOUNT_SECURITY_REQUEST_MAX_PER_DAY,
  ACCOUNT_SECURITY_REQUEST_RATE_WINDOW_HOURS,
  ACCOUNT_SECURITY_TOKEN_KINDS,
  ACCOUNT_SECURITY_REQUEST_SOURCES,
  ACCOUNT_SECURITY_CONFIRM_BASE_URL_DEFAULT,
  generateAccountSecurityToken,
  hashAccountSecurityToken,
  buildAccountSecurityConfirmLink,
  computeAccountSecurityTokenExpiry,
} from './account-security-tokens';

describe('@client/shared/account-security-tokens', () => {
  describe('constants', () => {
    it('ACCOUNT_SECURITY_TOKEN_BYTE_LENGTH is 32 (matches crypto default + S77 + S95)', () => {
      expect(ACCOUNT_SECURITY_TOKEN_BYTE_LENGTH).toBe(32);
    });

    it('ACCOUNT_SECURITY_TOKEN_EXPIRY_HOURS is 1 (S97 fresh-intent rationale)', () => {
      expect(ACCOUNT_SECURITY_TOKEN_EXPIRY_HOURS).toBe(1);
    });

    it('ACCOUNT_SECURITY_REQUEST_MAX_PER_DAY is 5', () => {
      expect(ACCOUNT_SECURITY_REQUEST_MAX_PER_DAY).toBe(5);
    });

    it('ACCOUNT_SECURITY_REQUEST_RATE_WINDOW_HOURS is 24', () => {
      expect(ACCOUNT_SECURITY_REQUEST_RATE_WINDOW_HOURS).toBe(24);
    });

    it('ACCOUNT_SECURITY_TOKEN_KINDS contains the S97 + S98 + S102 + S103 kinds', () => {
      expect(ACCOUNT_SECURITY_TOKEN_KINDS).toEqual([
        'self_service_force_reauth',
        'two_factor_disable',
        'two_factor_regenerate_codes',
        'webauthn_disable_credential',
        'webauthn_disable_full',
        'trusted_device_untrust',
        'trusted_device_untrust_all',
      ]);
    });

    it('ACCOUNT_SECURITY_REQUEST_SOURCES contains only "self_service" at S97', () => {
      expect(ACCOUNT_SECURITY_REQUEST_SOURCES).toEqual(['self_service']);
    });

    it('ACCOUNT_SECURITY_CONFIRM_BASE_URL_DEFAULT points at the production /account/security/confirm', () => {
      expect(ACCOUNT_SECURITY_CONFIRM_BASE_URL_DEFAULT).toBe(
        'https://portal.example.com/account/security/confirm'
      );
    });
  });

  describe('generateAccountSecurityToken', () => {
    it('returns plaintext + hash pair (43-char base64url + 64-char hex)', () => {
      const tok = generateAccountSecurityToken();
      expect(tok.plaintext.length).toBe(43);
      expect(tok.hash).toMatch(/^[a-f0-9]{64}$/);
    });

    it('successive calls produce distinct plaintexts', () => {
      const a = generateAccountSecurityToken();
      const b = generateAccountSecurityToken();
      expect(a.plaintext).not.toBe(b.plaintext);
    });
  });

  describe('hashAccountSecurityToken', () => {
    it('matches the canonical SHA-256 hex of input (parity with S77 + S95)', () => {
      const input = 'test-plaintext';
      const expected = createHash('sha256').update(input).digest('hex');
      expect(hashAccountSecurityToken(input)).toBe(expected);
    });

    it('matches generateAccountSecurityToken hash when given its plaintext', () => {
      const tok = generateAccountSecurityToken();
      expect(hashAccountSecurityToken(tok.plaintext)).toBe(tok.hash);
    });
  });

  describe('buildAccountSecurityConfirmLink', () => {
    it('builds the canonical production confirm URL by default', () => {
      const link = buildAccountSecurityConfirmLink('abc123');
      expect(link).toBe('https://portal.example.com/account/security/confirm?token=abc123');
    });

    it('accepts a baseUrl override for local dev', () => {
      const link = buildAccountSecurityConfirmLink(
        'xyz',
        'http://localhost:3000/account/security/confirm'
      );
      expect(link).toBe('http://localhost:3000/account/security/confirm?token=xyz');
    });
  });

  describe('computeAccountSecurityTokenExpiry', () => {
    it('adds exactly 1 hour to issuedAt', () => {
      const issuedAt = new Date('2026-05-16T12:00:00.000Z');
      const expiresAt = computeAccountSecurityTokenExpiry(issuedAt);
      expect(expiresAt.getTime() - issuedAt.getTime()).toBe(60 * 60 * 1000);
    });

    it('does not mutate the input Date', () => {
      const issuedAt = new Date('2026-05-16T12:00:00.000Z');
      const original = issuedAt.getTime();
      computeAccountSecurityTokenExpiry(issuedAt);
      expect(issuedAt.getTime()).toBe(original);
    });
  });
});
