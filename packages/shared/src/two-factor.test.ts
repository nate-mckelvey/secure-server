/**
 * packages/shared/src/two-factor.test.ts
 *
 * S98 — recovery code generator + hash parity + format/normalize round-trip.
 *
 * The hash-parity test validates the token-lifecycle pattern at N=4
 * (S77 + S95 + S97 + S98) — `hashRecoveryCode` MUST produce byte-for-byte
 * identical output to `hashToken` from @client/shared/crypto, otherwise
 * stored recovery-code hashes won't resolve at redeem time.
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { hashToken } from './crypto';
import {
  RECOVERY_CODE_COUNT,
  RECOVERY_CODE_DISPLAY_LENGTH,
  RECOVERY_CODE_DISPLAY_REGEX,
  RECOVERY_CODE_ENTROPY_BYTES,
  TOTP_ENROLL_VERIFY_MAX_PER_HOUR,
  TOTP_ISSUER,
  TOTP_SIGNIN_VERIFY_MAX_PER_HOUR,
  TOTP_VERIFY_RATE_WINDOW_SECONDS,
  TWO_FACTOR_AUDIT_ACTIONS,
  TWO_FACTOR_REQUEST_SOURCES,
  formatRecoveryCode,
  generateRecoveryCodes,
  hashRecoveryCode,
  normalizeRecoveryCode,
} from './two-factor';

describe('@client/shared/two-factor', () => {
  describe('constants', () => {
    it('RECOVERY_CODE_COUNT = 10 (industry default)', () => {
      expect(RECOVERY_CODE_COUNT).toBe(10);
    });
    it('RECOVERY_CODE_ENTROPY_BYTES = 8 (64-bit CSPRNG; 60-bit effective)', () => {
      expect(RECOVERY_CODE_ENTROPY_BYTES).toBe(8);
    });
    it('RECOVERY_CODE_DISPLAY_LENGTH = 12 (XXXX-XXXX-XXXX)', () => {
      expect(RECOVERY_CODE_DISPLAY_LENGTH).toBe(12);
    });
    it('TOTP_ISSUER is Client Portal', () => {
      expect(TOTP_ISSUER).toBe('Client Portal');
    });
    it('TOTP_ENROLL_VERIFY_MAX_PER_HOUR = 5', () => {
      expect(TOTP_ENROLL_VERIFY_MAX_PER_HOUR).toBe(5);
    });
    it('TOTP_SIGNIN_VERIFY_MAX_PER_HOUR = 5', () => {
      expect(TOTP_SIGNIN_VERIFY_MAX_PER_HOUR).toBe(5);
    });
    it('TOTP_VERIFY_RATE_WINDOW_SECONDS = 3600 (1 hour)', () => {
      expect(TOTP_VERIFY_RATE_WINDOW_SECONDS).toBe(3600);
    });
    it('TWO_FACTOR_REQUEST_SOURCES contains only self_service at S98', () => {
      expect(TWO_FACTOR_REQUEST_SOURCES).toEqual(['self_service']);
    });
    it('TWO_FACTOR_AUDIT_ACTIONS namespace under user.two_factor.*', () => {
      for (const action of Object.values(TWO_FACTOR_AUDIT_ACTIONS)) {
        expect(action.startsWith('user.two_factor.')).toBe(true);
      }
    });
  });

  describe('generateRecoveryCodes', () => {
    it('returns exactly 10 codes by default', () => {
      const codes = generateRecoveryCodes();
      expect(codes.length).toBe(10);
    });

    it('accepts an explicit count', () => {
      expect(generateRecoveryCodes(5).length).toBe(5);
      expect(generateRecoveryCodes(20).length).toBe(20);
    });

    it('rejects non-positive count', () => {
      expect(() => generateRecoveryCodes(0)).toThrow(/count/);
      expect(() => generateRecoveryCodes(-1)).toThrow(/count/);
    });

    it('every code matches the display regex (XXXX-XXXX-XXXX)', () => {
      const codes = generateRecoveryCodes();
      for (const c of codes) {
        expect(c).toMatch(RECOVERY_CODE_DISPLAY_REGEX);
      }
    });

    it('all 10 codes in a batch are distinct (CSPRNG entropy)', () => {
      const codes = generateRecoveryCodes();
      expect(new Set(codes).size).toBe(10);
    });

    it('successive batches produce distinct codes', () => {
      const a = new Set(generateRecoveryCodes());
      const b = new Set(generateRecoveryCodes());
      let overlap = 0;
      for (const x of a) {
        if (b.has(x)) overlap++;
      }
      // The probability of any overlap between 10+10 60-bit codes is
      // ~1e-16; if this test ever flakes, our CSPRNG is broken.
      expect(overlap).toBe(0);
    });
  });

  describe('formatRecoveryCode + normalizeRecoveryCode round-trip', () => {
    it('format adds hyphens between groups of 4', () => {
      expect(formatRecoveryCode('AAAABBBBCCCC')).toBe('AAAA-BBBB-CCCC');
    });

    it('normalize strips hyphens', () => {
      expect(normalizeRecoveryCode('AAAA-BBBB-CCCC')).toBe('AAAABBBBCCCC');
    });

    it('normalize strips whitespace', () => {
      expect(normalizeRecoveryCode('AAAA BBBB CCCC')).toBe('AAAABBBBCCCC');
    });

    it('normalize tolerates lowercase', () => {
      expect(normalizeRecoveryCode('aaaa-bbbb-cccc')).toBe('AAAABBBBCCCC');
    });

    it('normalize returns null on wrong length', () => {
      expect(normalizeRecoveryCode('AAA-BBB-CCC')).toBe(null);
      expect(normalizeRecoveryCode('AAAAAAAAAAAAA')).toBe(null);
    });

    it('normalize returns null on invalid base32 chars', () => {
      expect(normalizeRecoveryCode('AAAA-BBBB-1110')).toBe(null);
      expect(normalizeRecoveryCode('AAAA-BBBB-CCC!')).toBe(null);
    });

    it('normalize returns null on non-string input', () => {
      expect(normalizeRecoveryCode(123 as unknown as string)).toBe(null);
    });

    it('round-trip: format(normalize(displayed)) === displayed', () => {
      const codes = generateRecoveryCodes(20);
      for (const code of codes) {
        const normalized = normalizeRecoveryCode(code);
        expect(normalized).not.toBe(null);
        expect(formatRecoveryCode(normalized!)).toBe(code);
      }
    });

    it('format rejects non-normalized input', () => {
      expect(() => formatRecoveryCode('AAAA-BBBB-CCCC')).toThrow();
      expect(() => formatRecoveryCode('AAAABBBB')).toThrow();
      expect(() => formatRecoveryCode('aaaabbbbcccc')).toThrow();
    });
  });

  describe('hashRecoveryCode', () => {
    it('returns 64-char SHA-256 hex digest', () => {
      const hashed = hashRecoveryCode('AAAABBBBCCCC');
      expect(hashed).toMatch(/^[a-f0-9]{64}$/);
    });

    it('is deterministic', () => {
      const a = hashRecoveryCode('AAAABBBBCCCC');
      const b = hashRecoveryCode('AAAABBBBCCCC');
      expect(a).toBe(b);
    });

    it('rejects non-normalized input', () => {
      expect(() => hashRecoveryCode('AAAA-BBBB-CCCC')).toThrow();
      expect(() => hashRecoveryCode('aaaabbbbcccc')).toThrow();
    });

    // -----------------------------------------------------------------------
    // LOAD-BEARING PARITY — N=4 validation of S77/S95/S97 token-lifecycle.
    // hashRecoveryCode MUST byte-for-byte equal hashToken (the canonical
    // primitive from @client/shared/crypto). If this ever fails, the recovery
    // code consumer is silently using a different hash impl and existing
    // user_2fa_recovery_codes rows won't resolve.
    // -----------------------------------------------------------------------
    it('PARITY: byte-identical to hashToken (S77/S95/S97 primitive)', () => {
      const fixtures = ['AAAABBBBCCCC', 'JBSWY3DPEHPK', '7777777777AA'];
      for (const fx of fixtures) {
        expect(hashRecoveryCode(fx)).toBe(hashToken(fx));
      }
    });

    it('PARITY: matches inline createHash sha256 expression (cross-validates with hashToken)', () => {
      const fixture = 'AAAABBBBCCCC';
      const inline = createHash('sha256').update(fixture).digest('hex');
      expect(hashRecoveryCode(fixture)).toBe(inline);
    });
  });
});
