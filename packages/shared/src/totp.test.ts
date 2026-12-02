/**
 * packages/shared/src/totp.test.ts
 *
 * S98 — LOAD-BEARING RFC 6238 Appendix B byte-for-byte parity tests.
 *
 * The RFC vectors are the canonical defense against the
 * "CRYPTO BYTE-FOR-BYTE PARITY FOOTGUN" codified in the S98 brief.
 * If our `computeTotpCode` ever stops matching the RFC vectors, any
 * authenticator app (Google Authenticator, 1Password, Authy, Microsoft
 * Authenticator, Aegis) will silently fail to verify enrolled users.
 *
 * RFC 6238 Appendix B test vector setup:
 *   K (SHA-1 secret) = ASCII "12345678901234567890" (20 bytes)
 *   8-digit codes at fixed unix timestamps.
 */

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_TOTP_DIGITS,
  DEFAULT_TOTP_PERIOD_SECONDS,
  DEFAULT_TOTP_SECRET_BYTE_LENGTH,
  DEFAULT_TOTP_VERIFY_WINDOW,
  base32Decode,
  base32Encode,
  buildOtpauthUri,
  computeTotpCode,
  generateTotpSecret,
  verifyTotpCode,
} from './totp';

const RFC_SECRET_SHA1 = Buffer.from('12345678901234567890', 'ascii');

describe('@client/shared/totp', () => {
  describe('constants', () => {
    it('DEFAULT_TOTP_SECRET_BYTE_LENGTH = 20 (matches RFC 4226 SHA-1 default)', () => {
      expect(DEFAULT_TOTP_SECRET_BYTE_LENGTH).toBe(20);
    });
    it('DEFAULT_TOTP_DIGITS = 6 (universal authenticator-app expectation)', () => {
      expect(DEFAULT_TOTP_DIGITS).toBe(6);
    });
    it('DEFAULT_TOTP_PERIOD_SECONDS = 30 (RFC 6238 default)', () => {
      expect(DEFAULT_TOTP_PERIOD_SECONDS).toBe(30);
    });
    it('DEFAULT_TOTP_VERIFY_WINDOW = 1 (±30s = 90s total drift tolerance)', () => {
      expect(DEFAULT_TOTP_VERIFY_WINDOW).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // LOAD-BEARING — RFC 6238 Appendix B vectors (SHA-1, 8 digits).
  //
  // Source: https://www.rfc-editor.org/rfc/rfc6238#appendix-B
  // -------------------------------------------------------------------------

  describe('PARITY — RFC 6238 Appendix B SHA-1 8-digit vectors', () => {
    const VECTORS: Array<{ unixSeconds: number; expected: string }> = [
      { unixSeconds: 59, expected: '94287082' },
      { unixSeconds: 1111111109, expected: '07081804' },
      { unixSeconds: 1111111111, expected: '14050471' },
      { unixSeconds: 1234567890, expected: '89005924' },
      { unixSeconds: 2000000000, expected: '69279037' },
      // 64-bit territory — counter > 2^32 / 30 ≈ 143M. Verifies BigInt
      // 8-byte big-endian counter encoding is correct.
      { unixSeconds: 20000000000, expected: '65353130' },
    ];

    for (const { unixSeconds, expected } of VECTORS) {
      it(`T=${unixSeconds} → ${expected}`, () => {
        const code = computeTotpCode({
          secret: RFC_SECRET_SHA1,
          unixSeconds,
          digits: 8,
          algorithm: 'SHA1',
          period: 30,
        });
        expect(code).toBe(expected);
      });
    }
  });

  describe('computeTotpCode', () => {
    it('pads to digit length with leading zeros', () => {
      // The RFC T=1111111109 vector has a leading-zero 8-digit code; verify
      // the padding (the integer mod 10^8 was 7081804, which formats as
      // '07081804').
      const code = computeTotpCode({
        secret: RFC_SECRET_SHA1,
        unixSeconds: 1111111109,
        digits: 8,
      });
      expect(code.length).toBe(8);
      expect(code.startsWith('0')).toBe(true);
    });

    it('produces 6-digit output by default', () => {
      const code = computeTotpCode({
        secret: RFC_SECRET_SHA1,
        unixSeconds: 1234567890,
      });
      expect(code).toMatch(/^\d{6}$/);
    });

    it('is deterministic — same inputs produce same output', () => {
      const a = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: 1234567890 });
      const b = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: 1234567890 });
      expect(a).toBe(b);
    });

    it('rolls over to a different code on next period', () => {
      const t = 1234567890;
      const aligned = Math.floor(t / 30) * 30;
      const a = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: aligned });
      const b = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: aligned + 30 });
      expect(a).not.toBe(b);
    });

    it('produces the same code anywhere within a 30s period', () => {
      const periodStart = 1700000000;
      const aligned = Math.floor(periodStart / 30) * 30;
      const at0 = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: aligned });
      const at15 = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: aligned + 15 });
      const at29 = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: aligned + 29 });
      expect(at0).toBe(at15);
      expect(at15).toBe(at29);
    });

    it('rejects digits < 6 or > 10', () => {
      expect(() => computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: 0, digits: 5 })).toThrow(
        /digits/
      );
      expect(() =>
        computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: 0, digits: 11 })
      ).toThrow(/digits/);
    });

    it('rejects non-positive period', () => {
      expect(() => computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: 0, period: 0 })).toThrow(
        /period/
      );
      expect(() =>
        computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: 0, period: -1 })
      ).toThrow(/period/);
    });

    it('rejects non-finite unixSeconds', () => {
      expect(() => computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: Number.NaN })).toThrow(
        /unixSeconds/
      );
    });
  });

  describe('generateTotpSecret', () => {
    it('returns 20-byte secret + base32 form by default', () => {
      const tok = generateTotpSecret();
      expect(tok.secret.length).toBe(20);
      // 20 bytes * 8 / 5 = 32 base32 chars (no padding needed)
      expect(tok.base32.length).toBe(32);
      expect(tok.base32).toMatch(/^[A-Z2-7]+$/);
    });

    it('successive calls produce distinct secrets', () => {
      const a = generateTotpSecret();
      const b = generateTotpSecret();
      expect(a.base32).not.toBe(b.base32);
    });

    it('rejects byteLength below 16', () => {
      expect(() => generateTotpSecret({ byteLength: 15 })).toThrow(/byteLength/);
    });

    it('round-trip base32 encode/decode preserves bytes', () => {
      const tok = generateTotpSecret();
      const decoded = base32Decode(tok.base32);
      expect(decoded.equals(tok.secret)).toBe(true);
    });
  });

  describe('verifyTotpCode', () => {
    it('verifies the current code at the same instant', () => {
      const t = 1700000000;
      const code = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: t });
      const r = verifyTotpCode({ secret: RFC_SECRET_SHA1, code, unixSeconds: t });
      expect(r.valid).toBe(true);
      expect(r.matchedWindow).toBe(0);
    });

    it('accepts a code from -1 step (clock drift forward 30s)', () => {
      const t = 1700000000;
      const code = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: t - 30 });
      const r = verifyTotpCode({ secret: RFC_SECRET_SHA1, code, unixSeconds: t });
      expect(r.valid).toBe(true);
      expect(r.matchedWindow).toBe(-1);
    });

    it('accepts a code from +1 step (clock drift backward 30s)', () => {
      const t = 1700000000;
      const code = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: t + 30 });
      const r = verifyTotpCode({ secret: RFC_SECRET_SHA1, code, unixSeconds: t });
      expect(r.valid).toBe(true);
      expect(r.matchedWindow).toBe(1);
    });

    it('rejects a code from -2 steps (60s drift exceeds ±1 default window)', () => {
      const t = 1700000000;
      const code = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: t - 60 });
      const r = verifyTotpCode({ secret: RFC_SECRET_SHA1, code, unixSeconds: t });
      expect(r.valid).toBe(false);
      expect(r.matchedWindow).toBe(null);
    });

    it('rejects a code from +2 steps (60s drift exceeds ±1 default window)', () => {
      const t = 1700000000;
      const code = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: t + 60 });
      const r = verifyTotpCode({ secret: RFC_SECRET_SHA1, code, unixSeconds: t });
      expect(r.valid).toBe(false);
    });

    it('accepts a wider window=2 (±60s tolerance)', () => {
      const t = 1700000000;
      const code = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: t + 60 });
      const r = verifyTotpCode({
        secret: RFC_SECRET_SHA1,
        code,
        unixSeconds: t,
        window: 2,
      });
      expect(r.valid).toBe(true);
      expect(r.matchedWindow).toBe(2);
    });

    it('rejects a wrong code', () => {
      const r = verifyTotpCode({
        secret: RFC_SECRET_SHA1,
        code: '000000',
        unixSeconds: 1700000000,
      });
      // Vanishingly unlikely '000000' happens to be the valid code at this
      // instant, but defensive — if this flakes one day, change the
      // unixSeconds.
      expect(r.valid).toBe(false);
    });

    it('rejects malformed input (non-digits)', () => {
      const r = verifyTotpCode({
        secret: RFC_SECRET_SHA1,
        code: 'abc123',
        unixSeconds: 1700000000,
      });
      expect(r.valid).toBe(false);
    });

    it('rejects wrong digit count', () => {
      const r = verifyTotpCode({
        secret: RFC_SECRET_SHA1,
        code: '1234',
        unixSeconds: 1700000000,
      });
      expect(r.valid).toBe(false);
    });

    it('normalizes whitespace + hyphen separators (1Password copy-paste shape)', () => {
      const t = 1700000000;
      const code = computeTotpCode({ secret: RFC_SECRET_SHA1, unixSeconds: t });
      const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
      const hyphenated = `${code.slice(0, 3)}-${code.slice(3)}`;
      expect(verifyTotpCode({ secret: RFC_SECRET_SHA1, code: spaced, unixSeconds: t }).valid).toBe(
        true
      );
      expect(
        verifyTotpCode({ secret: RFC_SECRET_SHA1, code: hyphenated, unixSeconds: t }).valid
      ).toBe(true);
    });

    it('rejects non-string input gracefully', () => {
      const r = verifyTotpCode({
        secret: RFC_SECRET_SHA1,
        code: 123456 as unknown as string,
        unixSeconds: 1700000000,
      });
      expect(r.valid).toBe(false);
    });
  });

  describe('buildOtpauthUri', () => {
    it('builds the canonical otpauth:// URI', () => {
      const uri = buildOtpauthUri({
        accountName: 'user@example.com',
        issuer: 'example.com',
        base32Secret: 'JBSWY3DPEHPK3PXP',
      });
      expect(uri).toBe(
        'otpauth://totp/example.com:user%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=example.com&algorithm=SHA1&digits=6&period=30'
      );
    });

    it('URL-encodes special chars in the account name', () => {
      const uri = buildOtpauthUri({
        accountName: 'user+tag@example.com',
        issuer: 'example.com',
        base32Secret: 'AAAA',
      });
      expect(uri).toContain('user%2Btag%40example.com');
    });

    it('URL-encodes special chars in the issuer', () => {
      const uri = buildOtpauthUri({
        accountName: 'u@e.com',
        issuer: 'acme & co',
        base32Secret: 'AAAA',
      });
      expect(uri).toContain('acme%20%26%20co:u%40e.com');
    });
  });

  describe('base32 encode/decode', () => {
    it('encodes empty buffer to empty string', () => {
      expect(base32Encode(Buffer.alloc(0))).toBe('');
    });

    it('encodes known-fixture 20-byte secret', () => {
      // The RFC SHA-1 secret = ASCII "12345678901234567890" base32-encoded
      // is the well-known value below (Google Authenticator displays this
      // in scan-failure fallback dialogs):
      expect(base32Encode(RFC_SECRET_SHA1)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    });

    it('round-trips arbitrary bytes', () => {
      for (let i = 0; i < 10; i++) {
        const len = (i % 5) + 1;
        const bytes = Buffer.from(Array.from({ length: len }, (_, j) => (i * 7 + j * 13) & 0xff));
        const decoded = base32Decode(base32Encode(bytes));
        expect(decoded.equals(bytes)).toBe(true);
      }
    });

    it('decode tolerates whitespace + hyphens + padding', () => {
      const encoded = base32Encode(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      const decoratedInput = `${encoded.slice(0, 4)} ${encoded.slice(4, 8)}-${encoded.slice(8)}===`;
      expect(base32Decode(decoratedInput)).toEqual(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    });

    it('decode tolerates lowercase', () => {
      const encoded = base32Encode(Buffer.from([0x01, 0x02, 0x03]));
      expect(base32Decode(encoded.toLowerCase())).toEqual(Buffer.from([0x01, 0x02, 0x03]));
    });

    it('decode rejects invalid characters', () => {
      expect(() => base32Decode('A1!@')).toThrow();
    });
  });
});
