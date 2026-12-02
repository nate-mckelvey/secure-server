/**
 * packages/shared/src/encryption.test.ts
 *
 * S98 — round-trip + tamper-rejection + key-mismatch + key-rotation
 * positive tests for the AES-256-GCM encryption primitive at @client/shared/
 * encryption.ts.
 *
 * The tamper-rejection tests are the canonical defense against the
 * "GCM AUTH-TAG TAMPERING FOOTGUN" codified in the S98 brief — if GCM
 * auth-tag verification is silently bypassed, a tampered TOTP secret blob
 * could be silently re-encrypted with attacker-chosen plaintext after the
 * fact.
 */

import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ENCRYPTION_KEY_ID,
  DecryptionFailedError,
  InvalidEncryptionKeyError,
  decodeBase64Key,
  decrypt,
  decryptWithFallback,
  encrypt,
  loadTotpEncryptionKeyFromEnv,
  loadTotpEncryptionKeySecondaryFromEnv,
} from './encryption';

function freshKey(): Buffer {
  return randomBytes(32);
}

describe('@client/shared/encryption', () => {
  describe('DEFAULT_ENCRYPTION_KEY_ID', () => {
    it("is 'default' at S98 (key rotation is carry-90; deferred)", () => {
      expect(DEFAULT_ENCRYPTION_KEY_ID).toBe('default');
    });
  });

  describe('encrypt + decrypt round-trip', () => {
    it('round-trips a short ASCII string', () => {
      const key = freshKey();
      const plaintext = 'JBSWY3DPEHPK3PXP'; // representative base32 TOTP secret
      const enc = encrypt({ plaintext, key });
      expect(enc.encryptedBlob).not.toContain(plaintext);
      expect(decrypt({ encryptedBlob: enc.encryptedBlob, key })).toBe(plaintext);
    });

    it('round-trips a longer plaintext', () => {
      const key = freshKey();
      const plaintext = 'A'.repeat(200);
      const enc = encrypt({ plaintext, key });
      expect(decrypt({ encryptedBlob: enc.encryptedBlob, key })).toBe(plaintext);
    });

    it('round-trips unicode', () => {
      const key = freshKey();
      const plaintext = 'unicode: 日本語テスト 🔐';
      const enc = encrypt({ plaintext, key });
      expect(decrypt({ encryptedBlob: enc.encryptedBlob, key })).toBe(plaintext);
    });

    it('round-trips empty plaintext', () => {
      const key = freshKey();
      const enc = encrypt({ plaintext: '', key });
      expect(decrypt({ encryptedBlob: enc.encryptedBlob, key })).toBe('');
    });

    it('produces a base64 blob (no newlines, only base64 alphabet)', () => {
      const key = freshKey();
      const enc = encrypt({ plaintext: 'hello', key });
      expect(enc.encryptedBlob).toMatch(/^[A-Za-z0-9+/]+=*$/);
    });

    it('stamps encryptionKeyId default when none supplied', () => {
      const key = freshKey();
      const enc = encrypt({ plaintext: 'x', key });
      expect(enc.encryptionKeyId).toBe(DEFAULT_ENCRYPTION_KEY_ID);
    });

    it('accepts a custom encryptionKeyId (for future rotation)', () => {
      const key = freshKey();
      const enc = encrypt({ plaintext: 'x', key, encryptionKeyId: 'rot_2027' });
      expect(enc.encryptionKeyId).toBe('rot_2027');
    });

    it('produces distinct blobs on successive encrypts of the same plaintext (random IV)', () => {
      const key = freshKey();
      const e1 = encrypt({ plaintext: 'same', key });
      const e2 = encrypt({ plaintext: 'same', key });
      expect(e1.encryptedBlob).not.toBe(e2.encryptedBlob);
      // Both must decrypt back to the same plaintext.
      expect(decrypt({ encryptedBlob: e1.encryptedBlob, key })).toBe('same');
      expect(decrypt({ encryptedBlob: e2.encryptedBlob, key })).toBe('same');
    });
  });

  describe('tamper-rejection (GCM auth tag)', () => {
    it('rejects ciphertext flipped by a single byte', () => {
      const key = freshKey();
      const enc = encrypt({ plaintext: 'JBSWY3DPEHPK3PXP', key });
      const raw = Buffer.from(enc.encryptedBlob, 'base64');
      // Flip the last byte (inside the ciphertext region).
      raw[raw.length - 1] = raw[raw.length - 1]! ^ 0xff;
      const tampered = raw.toString('base64');
      expect(() => decrypt({ encryptedBlob: tampered, key })).toThrow(DecryptionFailedError);
    });

    it('rejects a flipped auth tag byte', () => {
      const key = freshKey();
      const enc = encrypt({ plaintext: 'x', key });
      const raw = Buffer.from(enc.encryptedBlob, 'base64');
      // Auth tag bytes 12..27. Flip byte 20.
      raw[20] = raw[20]! ^ 0xff;
      expect(() => decrypt({ encryptedBlob: raw.toString('base64'), key })).toThrow(
        DecryptionFailedError
      );
    });

    it('rejects a flipped IV byte', () => {
      const key = freshKey();
      const enc = encrypt({ plaintext: 'x', key });
      const raw = Buffer.from(enc.encryptedBlob, 'base64');
      // IV bytes 0..11. Flip byte 5.
      raw[5] = raw[5]! ^ 0xff;
      expect(() => decrypt({ encryptedBlob: raw.toString('base64'), key })).toThrow(
        DecryptionFailedError
      );
    });

    it('rejects a blob too short to contain IV + auth tag', () => {
      const key = freshKey();
      expect(() =>
        decrypt({ encryptedBlob: Buffer.from('shortblob').toString('base64'), key })
      ).toThrow(DecryptionFailedError);
    });
  });

  describe('key mismatch', () => {
    it('decrypting with a different key fails (auth tag mismatches)', () => {
      const keyA = freshKey();
      const keyB = freshKey();
      const enc = encrypt({ plaintext: 'secret', key: keyA });
      expect(() => decrypt({ encryptedBlob: enc.encryptedBlob, key: keyB })).toThrow(
        DecryptionFailedError
      );
    });

    it('encrypting with the same key + decrypting with the same key always succeeds', () => {
      const key = freshKey();
      for (let i = 0; i < 10; i++) {
        const enc = encrypt({ plaintext: `iteration-${i}`, key });
        expect(decrypt({ encryptedBlob: enc.encryptedBlob, key })).toBe(`iteration-${i}`);
      }
    });
  });

  describe('decodeBase64Key', () => {
    it('decodes a valid 32-byte base64 key', () => {
      const raw = randomBytes(32).toString('base64');
      const decoded = decodeBase64Key(raw);
      expect(decoded.length).toBe(32);
    });

    it('throws InvalidEncryptionKeyError on undefined', () => {
      expect(() => decodeBase64Key(undefined)).toThrow(InvalidEncryptionKeyError);
    });

    it('throws InvalidEncryptionKeyError on null', () => {
      expect(() => decodeBase64Key(null)).toThrow(InvalidEncryptionKeyError);
    });

    it('throws InvalidEncryptionKeyError on empty string', () => {
      expect(() => decodeBase64Key('')).toThrow(InvalidEncryptionKeyError);
    });

    it('throws InvalidEncryptionKeyError on whitespace-only', () => {
      expect(() => decodeBase64Key('   ')).toThrow(InvalidEncryptionKeyError);
    });

    it('throws on wrong byte length (24 bytes)', () => {
      const raw = randomBytes(24).toString('base64');
      expect(() => decodeBase64Key(raw)).toThrow(/expected 32/);
    });

    it('throws on wrong byte length (64 bytes)', () => {
      const raw = randomBytes(64).toString('base64');
      expect(() => decodeBase64Key(raw)).toThrow(/expected 32/);
    });

    it('rejects all-zero key (trivially weak fixture)', () => {
      const raw = Buffer.alloc(32, 0).toString('base64');
      expect(() => decodeBase64Key(raw)).toThrow(/trivially-weak/);
    });

    it('rejects all-0xFF key (trivially weak fixture)', () => {
      const raw = Buffer.alloc(32, 0xff).toString('base64');
      expect(() => decodeBase64Key(raw)).toThrow(/trivially-weak/);
    });
  });

  describe('loadTotpEncryptionKeyFromEnv', () => {
    it('loads from supplied env override', () => {
      const raw = randomBytes(32).toString('base64');
      const key = loadTotpEncryptionKeyFromEnv({ TOTP_ENCRYPTION_KEY: raw } as Record<
        string,
        string | undefined
      >);
      expect(key.length).toBe(32);
    });

    it('throws InvalidEncryptionKeyError when env var unset', () => {
      expect(() => loadTotpEncryptionKeyFromEnv({} as Record<string, string | undefined>)).toThrow(
        InvalidEncryptionKeyError
      );
    });

    it('throws InvalidEncryptionKeyError when env var malformed', () => {
      expect(() =>
        loadTotpEncryptionKeyFromEnv({
          TOTP_ENCRYPTION_KEY: 'not-a-valid-32-byte-key',
        } as Record<string, string | undefined>)
      ).toThrow(InvalidEncryptionKeyError);
    });
  });

  describe('encrypt input validation', () => {
    it('throws InvalidEncryptionKeyError when key is wrong length', () => {
      expect(() => encrypt({ plaintext: 'x', key: Buffer.alloc(16) })).toThrow(
        InvalidEncryptionKeyError
      );
    });
  });

  describe('decrypt input validation', () => {
    it('throws InvalidEncryptionKeyError when key is wrong length', () => {
      const validEnc = encrypt({ plaintext: 'x', key: freshKey() });
      expect(() =>
        decrypt({ encryptedBlob: validEnc.encryptedBlob, key: Buffer.alloc(16) })
      ).toThrow(InvalidEncryptionKeyError);
    });
  });

  // S106 — dual-key rotation transition support.
  describe('loadTotpEncryptionKeySecondaryFromEnv', () => {
    it('returns null when env var unset (steady state)', () => {
      expect(
        loadTotpEncryptionKeySecondaryFromEnv({} as Record<string, string | undefined>)
      ).toBeNull();
    });

    it('returns null when env var empty string', () => {
      expect(
        loadTotpEncryptionKeySecondaryFromEnv({ TOTP_ENCRYPTION_KEY_SECONDARY: '' } as Record<
          string,
          string | undefined
        >)
      ).toBeNull();
    });

    it('returns null when env var whitespace-only', () => {
      expect(
        loadTotpEncryptionKeySecondaryFromEnv({ TOTP_ENCRYPTION_KEY_SECONDARY: '   ' } as Record<
          string,
          string | undefined
        >)
      ).toBeNull();
    });

    it('returns a 32-byte Buffer when env var holds a valid base64 key', () => {
      const raw = randomBytes(32).toString('base64');
      const key = loadTotpEncryptionKeySecondaryFromEnv({
        TOTP_ENCRYPTION_KEY_SECONDARY: raw,
      } as Record<string, string | undefined>);
      expect(key).not.toBeNull();
      expect(key!.length).toBe(32);
    });

    it('throws InvalidEncryptionKeyError when env var set-but-malformed (rotation-time typo hard-fails)', () => {
      expect(() =>
        loadTotpEncryptionKeySecondaryFromEnv({
          TOTP_ENCRYPTION_KEY_SECONDARY: 'not-a-valid-32-byte-key',
        } as Record<string, string | undefined>)
      ).toThrow(InvalidEncryptionKeyError);
    });
  });

  describe('decryptWithFallback', () => {
    it('uses primary in steady state (secondaryKey omitted)', () => {
      const key = freshKey();
      const enc = encrypt({ plaintext: 'hello', key });
      const result = decryptWithFallback({
        encryptedBlob: enc.encryptedBlob,
        primaryKey: key,
      });
      expect(result.plaintext).toBe('hello');
      expect(result.usedKey).toBe('primary');
    });

    it('uses primary when both keys present and primary matches', () => {
      const primary = freshKey();
      const secondary = freshKey();
      const enc = encrypt({ plaintext: 'hello', key: primary });
      const result = decryptWithFallback({
        encryptedBlob: enc.encryptedBlob,
        primaryKey: primary,
        secondaryKey: secondary,
      });
      expect(result.plaintext).toBe('hello');
      expect(result.usedKey).toBe('primary');
    });

    it('falls back to secondary when primary auth-tag fails (mid-rotation legacy blob)', () => {
      const oldKey = freshKey();
      const newKey = freshKey();
      // Blob was encrypted with the OLD key (now the secondary during
      // transition); after rotation, primary is the new key.
      const enc = encrypt({ plaintext: 'legacy-secret', key: oldKey });
      const result = decryptWithFallback({
        encryptedBlob: enc.encryptedBlob,
        primaryKey: newKey,
        secondaryKey: oldKey,
      });
      expect(result.plaintext).toBe('legacy-secret');
      expect(result.usedKey).toBe('secondary');
    });

    it('throws DecryptionFailedError when BOTH keys fail (neither matches the blob)', () => {
      const blobKey = freshKey();
      const enc = encrypt({ plaintext: 'x', key: blobKey });
      const wrongA = freshKey();
      const wrongB = freshKey();
      expect(() =>
        decryptWithFallback({
          encryptedBlob: enc.encryptedBlob,
          primaryKey: wrongA,
          secondaryKey: wrongB,
        })
      ).toThrow(DecryptionFailedError);
    });

    it('throws DecryptionFailedError with secondaryKey=null when primary fails (steady state with explicit null)', () => {
      const blobKey = freshKey();
      const enc = encrypt({ plaintext: 'x', key: blobKey });
      const wrong = freshKey();
      expect(() =>
        decryptWithFallback({
          encryptedBlob: enc.encryptedBlob,
          primaryKey: wrong,
          secondaryKey: null,
        })
      ).toThrow(DecryptionFailedError);
    });

    it('propagates non-DecryptionFailedError errors immediately (no fallback for InvalidEncryptionKeyError)', () => {
      const blobKey = freshKey();
      const enc = encrypt({ plaintext: 'x', key: blobKey });
      const secondary = freshKey();
      // Wrong-length primary triggers InvalidEncryptionKeyError, not
      // DecryptionFailedError — fallback should NOT trigger.
      expect(() =>
        decryptWithFallback({
          encryptedBlob: enc.encryptedBlob,
          primaryKey: Buffer.alloc(16),
          secondaryKey: secondary,
        })
      ).toThrow(InvalidEncryptionKeyError);
    });
  });
});
