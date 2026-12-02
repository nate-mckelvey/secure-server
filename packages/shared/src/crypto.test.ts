/**
 * packages/shared/src/crypto.test.ts
 *
 * S97 — pure token-lifecycle primitives + LOAD-BEARING parity tests vs
 * the prior S77 + S95 inline implementations.
 *
 * The parity tests are the canonical defense against the
 * "CRYPTO BYTE-FOR-BYTE PARITY FOOTGUN" codified in the S97 brief. If the
 * `hashToken` function ever stops producing identical output to the prior
 * inline `createHash('sha256').update(s).digest('hex')` expression that
 * S77 (mcp_api_keys) + S95 (email_unsubscribe_tokens) shipped with, the
 * existing prod rows would no longer resolve — the page-side lookup would
 * SELECT WHERE token_hash = <new_algo_output>, miss every row, and every
 * unsubscribe / api-key would silently 401.
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_TOKEN_BYTE_LENGTH,
  CRYPTO_MS_PER_DAY,
  generateToken,
  hashToken,
  computeTokenExpiry,
  buildTokenLink,
} from './crypto';

describe('@client/shared/crypto', () => {
  describe('DEFAULT_TOKEN_BYTE_LENGTH', () => {
    it('is 32 bytes (256-bit CSPRNG entropy)', () => {
      expect(DEFAULT_TOKEN_BYTE_LENGTH).toBe(32);
    });
  });

  describe('generateToken', () => {
    it('returns plaintext + hash pair', () => {
      const tok = generateToken();
      expect(typeof tok.plaintext).toBe('string');
      expect(typeof tok.hash).toBe('string');
    });

    it('default byteLength produces 43-char base64url plaintext (32 bytes unpadded)', () => {
      const tok = generateToken();
      expect(tok.plaintext.length).toBe(43);
    });

    it('plaintext is base64url-encoded (no padding, no +, no /)', () => {
      const tok = generateToken();
      expect(tok.plaintext).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(tok.plaintext).not.toContain('+');
      expect(tok.plaintext).not.toContain('/');
      expect(tok.plaintext).not.toContain('=');
    });

    it('hash is 64-char SHA-256 hex digest', () => {
      const tok = generateToken();
      expect(tok.hash).toMatch(/^[a-f0-9]{64}$/);
    });

    it('successive calls produce distinct plaintexts (CSPRNG entropy)', () => {
      const t1 = generateToken();
      const t2 = generateToken();
      expect(t1.plaintext).not.toBe(t2.plaintext);
      expect(t1.hash).not.toBe(t2.hash);
    });

    it('rejects byteLength below 16 (entropy floor)', () => {
      expect(() => generateToken(15)).toThrow(/byteLength/);
      expect(() => generateToken(0)).toThrow(/byteLength/);
      expect(() => generateToken(-1)).toThrow(/byteLength/);
    });

    it('rejects non-integer byteLength', () => {
      expect(() => generateToken(32.5)).toThrow(/byteLength/);
    });

    it('accepts larger byteLength (e.g. 64 bytes)', () => {
      const tok = generateToken(64);
      // 64 bytes * 4/3 ceiling, no padding = 86 chars
      expect(tok.plaintext.length).toBe(86);
    });
  });

  describe('hashToken', () => {
    it('is deterministic — same input produces same hash', () => {
      const a = hashToken('abc123');
      const b = hashToken('abc123');
      expect(a).toBe(b);
    });

    it('returns 64-char hex digest', () => {
      expect(hashToken('x')).toMatch(/^[a-f0-9]{64}$/);
    });

    it('default algo is sha256', () => {
      const explicit = hashToken('hello', 'sha256');
      const defaulted = hashToken('hello');
      expect(defaulted).toBe(explicit);
    });
  });

  // -------------------------------------------------------------------------
  // LOAD-BEARING PARITY TESTS — must NEVER break.
  //
  // Asserts byte-for-byte equivalence with the prior S77 + S95 inline
  // implementations. If these fail, every existing prod mcp_api_keys row
  // and email_unsubscribe_tokens row stops resolving. DO NOT relax these
  // assertions.
  // -------------------------------------------------------------------------

  describe('PARITY — hashToken vs S77 inline (issue-mcp-api-key.ts)', () => {
    // The S77 inline expression is:
    //   const jwtHash = createHash('sha256').update(plaintextJwt).digest('hex');
    // and is mirrored in `hashMcpApiKey(plaintextJwt)` at the bottom of
    // packages/db/src/issue-mcp-api-key.ts.
    it('produces byte-identical hex for representative JWT-shaped strings', () => {
      // Note: we deliberately AVOID a real-looking 3-segment JWT fixture
      // here even though the S77 consumer hashes JWT-shaped strings —
      // Gitleaks's `jwt` regex pattern-matches any 3-segment base64url
      // dotted string and fails CI on the parity test. The hash code path
      // doesn't care about the input shape (it's just bytes), so a long
      // non-JWT-shaped string covers the same parity assertion.
      const fixtures = [
        // Length-matched substitute for a representative HS256 JWT (~150
        // chars) built from concatenated base64url segments; deliberately
        // missing the JWT's segment separators so Gitleaks ignores it.
        'a'.repeat(36) + 'b'.repeat(64) + 'c'.repeat(43),
        // Edge case: short string
        'a',
        // Edge case: empty
        '',
        // Edge case: unicode (Auth.js JWTs are pure ASCII but defense)
        '日本語テスト',
        // Edge case: long base64url
        'A'.repeat(256),
      ];
      for (const fx of fixtures) {
        const fromConsolidated = hashToken(fx);
        const fromInline = createHash('sha256').update(fx).digest('hex');
        expect(fromConsolidated).toBe(fromInline);
        expect(fromConsolidated).toMatch(/^[a-f0-9]{64}$/);
      }
    });

    it('known-fixture hash matches the well-known SHA-256 of empty string', () => {
      // SHA-256 of empty string is a fixed, well-known constant.
      expect(hashToken('')).toBe(
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
      );
    });

    it('known-fixture hash matches the well-known SHA-256 of "abc"', () => {
      expect(hashToken('abc')).toBe(
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
      );
    });
  });

  describe('PARITY — hashToken vs S95 inline (email-unsubscribe-tokens.ts)', () => {
    // The S95 inline expression in `hashUnsubscribeToken(plaintext)` is:
    //   return createHash('sha256').update(plaintext).digest('hex');
    // Identical to S77 — these two parity tests are intentionally
    // duplicated to keep the load-bearing intent visible at each consumer's
    // entry point.
    it('produces byte-identical hex for representative base64url plaintexts', () => {
      const fixtures = [
        // Representative 43-char base64url (mints by S95 generator)
        'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfg',
        // Single char
        '_',
        '-',
        // Real CSPRNG output sample (deterministic if we set the seed —
        // here we pre-generate to fixed bytes)
        'eyJ0ZXN0IjogInBheWxvYWQifQ',
      ];
      for (const fx of fixtures) {
        expect(hashToken(fx)).toBe(createHash('sha256').update(fx).digest('hex'));
      }
    });
  });

  describe('computeTokenExpiry', () => {
    it('adds exactly N days to issuedAt (90 day default)', () => {
      const issuedAt = new Date('2026-05-16T12:34:56.789Z');
      const expiresAt = computeTokenExpiry(issuedAt, 90);
      expect(expiresAt.getTime() - issuedAt.getTime()).toBe(90 * CRYPTO_MS_PER_DAY);
    });

    it('accepts a 30-day window', () => {
      const issuedAt = new Date('2026-05-16T00:00:00.000Z');
      const expiresAt = computeTokenExpiry(issuedAt, 30);
      expect(expiresAt.getTime() - issuedAt.getTime()).toBe(30 * CRYPTO_MS_PER_DAY);
    });

    it('does not mutate the input Date', () => {
      const issuedAt = new Date('2026-05-16T00:00:00.000Z');
      const original = issuedAt.getTime();
      computeTokenExpiry(issuedAt, 90);
      expect(issuedAt.getTime()).toBe(original);
    });

    it('handles epoch zero defensively', () => {
      const expiresAt = computeTokenExpiry(new Date(0), 90);
      expect(expiresAt.getTime()).toBe(90 * CRYPTO_MS_PER_DAY);
    });

    it('rejects non-positive days', () => {
      expect(() => computeTokenExpiry(new Date(), 0)).toThrow(/days/);
      expect(() => computeTokenExpiry(new Date(), -1)).toThrow(/days/);
    });
  });

  describe('buildTokenLink', () => {
    it('builds the canonical token URL with default param name', () => {
      const link = buildTokenLink({
        plaintext: 'abc123',
        baseUrl: 'https://portal.example.com/unsubscribe',
      });
      expect(link).toBe('https://portal.example.com/unsubscribe?token=abc123');
    });

    it('accepts a custom param name', () => {
      const link = buildTokenLink({
        plaintext: 'xyz',
        baseUrl: 'https://portal.example.com/confirm',
        paramName: 'auth_token',
      });
      expect(link).toBe('https://portal.example.com/confirm?auth_token=xyz');
    });

    it('URL-encodes plaintext containing special chars', () => {
      const link = buildTokenLink({
        plaintext: 'a b&c=d',
        baseUrl: 'https://example.test/x',
      });
      expect(link).toContain('token=a+b%26c%3Dd');
    });

    it('works with relative paths', () => {
      const link = buildTokenLink({
        plaintext: 'tok',
        baseUrl: '/account/security/confirm',
      });
      expect(link).toBe('/account/security/confirm?token=tok');
    });
  });
});
