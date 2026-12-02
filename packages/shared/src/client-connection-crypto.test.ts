/**
 * packages/shared/src/client-connection-crypto.test.ts — S176 Path DA, S292
 * dual-key cutover, S294 fallback removal + same-domain secondary slot.
 *
 * Vault encrypt/decrypt round-trip + key resolution over the S98 AES-256-GCM
 * substrate. Pure (no DB): every "row" is an in-memory blob produced by encrypt
 * under one env and decrypted under another.
 *
 * S294 changed the key model: the dedicated CLIENT_CONNECTIONS_ENCRYPTION_KEY is
 * now MANDATORY (no cross-domain 2FA-key borrow) and the rotation transition is
 * served by an OPTIONAL same-domain CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY.
 */

import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';

import {
  CLIENT_CONNECTIONS_DEDICATED_KEY_ID,
  CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV,
  CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY_ENV,
  decryptClientConnectionToken,
  encryptClientConnectionToken,
  isClientConnectionsVaultConfigured,
  resolveClientConnectionsEncryptionKey,
} from './client-connection-crypto';
import {
  DEFAULT_ENCRYPTION_KEY_ID,
  DecryptionFailedError,
  InvalidEncryptionKeyError,
  encrypt,
} from './encryption';

const KEY_A = Buffer.alloc(32, 7).toString('base64');
const KEY_B = randomBytes(32).toString('base64');
// A third, independent key so "all wrong" cases can't accidentally match.
const KEY_C = randomBytes(32).toString('base64');

const DEDICATED = CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV;
const SECONDARY = CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY_ENV;
// The old cross-domain env var (TOTP_ENCRYPTION_KEY), now INERT for this vault.
const LEGACY_TOTP_ENV = ['TOTP', 'ENCRYPTION', 'KEY'].join('_');

describe('client-connection-crypto', () => {
  it('round-trips a plaintext token with the dedicated key', () => {
    const env = { [DEDICATED]: KEY_A };
    const enc = encryptClientConnectionToken('ya29.secret-access-token', env);
    expect(enc.encryptedBlob).not.toContain('ya29');
    expect(decryptClientConnectionToken(enc.encryptedBlob, env)).toBe('ya29.secret-access-token');
  });

  it('resolves the dedicated key (the only primary), even with a secondary present', () => {
    const env = { [DEDICATED]: KEY_A, [SECONDARY]: KEY_B };
    expect(resolveClientConnectionsEncryptionKey(env).source).toBe('dedicated');
  });

  it('hard-fails when the dedicated key is unset — even if the secondary is set', () => {
    const env = { [SECONDARY]: KEY_B };
    expect(() => resolveClientConnectionsEncryptionKey(env)).toThrow(InvalidEncryptionKeyError);
    expect(isClientConnectionsVaultConfigured(env)).toBe(false);
  });

  it('hard-fails when neither key is set', () => {
    expect(() => resolveClientConnectionsEncryptionKey({})).toThrow();
    expect(isClientConnectionsVaultConfigured({})).toBe(false);
  });

  it('isClientConnectionsVaultConfigured true only when the dedicated key is present', () => {
    expect(isClientConnectionsVaultConfigured({ [DEDICATED]: KEY_A })).toBe(true);
    expect(isClientConnectionsVaultConfigured({ [SECONDARY]: KEY_B })).toBe(false);
  });

  it('the old cross-domain 2FA env var is INERT (no borrow)', () => {
    const env = { [LEGACY_TOTP_ENV]: KEY_B };
    expect(isClientConnectionsVaultConfigured(env)).toBe(false);
    expect(() => resolveClientConnectionsEncryptionKey(env)).toThrow(InvalidEncryptionKeyError);
  });

  it('decrypt with the wrong key throws (GCM auth tag)', () => {
    const encEnv = { [DEDICATED]: KEY_A };
    const otherEnv = { [DEDICATED]: KEY_B };
    const enc = encryptClientConnectionToken('secret', encEnv);
    expect(() => decryptClientConnectionToken(enc.encryptedBlob, otherEnv)).toThrow(
      DecryptionFailedError
    );
  });

  it('stamps the dedicated encryptionKeyId', () => {
    const enc = encryptClientConnectionToken('x', { [DEDICATED]: KEY_A });
    expect(enc.encryptionKeyId).toBe(CLIENT_CONNECTIONS_DEDICATED_KEY_ID);
  });

  it('empty-string key is treated as unset (whitespace guard)', () => {
    expect(isClientConnectionsVaultConfigured({ [DEDICATED]: '  ' })).toBe(false);
  });
});

/**
 * S294 key matrix — mandatory dedicated key + optional same-domain secondary.
 * KEY_A = dedicated (primary), KEY_B = secondary / a previous key.
 */
describe('client-connection-crypto — mandatory primary + secondary slot (S294)', () => {
  const PLAINTEXT = 'ya29.live-oauth-access-token';

  it('dedicated-only: round-trips and stamps the dedicated key id', () => {
    const env = { [DEDICATED]: KEY_A };
    const enc = encryptClientConnectionToken(PLAINTEXT, env);
    expect(enc.encryptionKeyId).toBe(CLIENT_CONNECTIONS_DEDICATED_KEY_ID);
    expect(enc.encryptedBlob).not.toContain('ya29');
    expect(decryptClientConnectionToken(enc.encryptedBlob, env, enc.encryptionKeyId)).toBe(
      PLAINTEXT
    );
  });

  it('secondary-only (primary unset): hard-fails on encrypt AND decrypt (primary mandatory)', () => {
    expect(() => encryptClientConnectionToken(PLAINTEXT, { [SECONDARY]: KEY_B })).toThrow(
      InvalidEncryptionKeyError
    );
    // A blob that DID decrypt under KEY_B cannot be read with only a secondary
    // configured — the dedicated key is mandatory.
    const blob = encrypt({ plaintext: PLAINTEXT, key: Buffer.from(KEY_B, 'base64') }).encryptedBlob;
    expect(() => decryptClientConnectionToken(blob, { [SECONDARY]: KEY_B })).toThrow(
      InvalidEncryptionKeyError
    );
  });

  it('both-set: writes use the dedicated key (stamps the dedicated id) and decrypt', () => {
    const env = { [DEDICATED]: KEY_A, [SECONDARY]: KEY_B };
    const enc = encryptClientConnectionToken(PLAINTEXT, env);
    expect(enc.encryptionKeyId).toBe(CLIENT_CONNECTIONS_DEDICATED_KEY_ID);
    expect(resolveClientConnectionsEncryptionKey(env).source).toBe('dedicated');
    expect(decryptClientConnectionToken(enc.encryptedBlob, env, enc.encryptionKeyId)).toBe(
      PLAINTEXT
    );
  });

  it('neither set: hard-fails on encrypt AND decrypt (never a hardcoded default)', () => {
    expect(() => encryptClientConnectionToken(PLAINTEXT, {})).toThrow(/is not set/);
    const enc = encryptClientConnectionToken(PLAINTEXT, { [DEDICATED]: KEY_A });
    expect(() => decryptClientConnectionToken(enc.encryptedBlob, {}, enc.encryptionKeyId)).toThrow(
      /is not set/
    );
  });

  it('LEGACY (now irreversible): a row written under the old 2FA key NO LONGER decrypts', () => {
    // Pre-S292 prod rows were encrypted under the borrowed 2FA key + stamped the
    // legacy 'default' id. With the borrow removed (S294), the dedicated env
    // cannot read such a row — recovery is restore-from-backup, not a code
    // fallback. (Every prod row was migrated to cc-dedicated-v1 in the S292
    // cutover, so none of these remain — proven by the prod integrity scan.)
    const legacy = encrypt({
      plaintext: PLAINTEXT,
      key: Buffer.from(KEY_B, 'base64'),
      encryptionKeyId: DEFAULT_ENCRYPTION_KEY_ID,
    });
    expect(legacy.encryptionKeyId).toBe(DEFAULT_ENCRYPTION_KEY_ID);
    const afterEnv = { [DEDICATED]: KEY_A }; // the old 2FA key is NOT configured here
    expect(() =>
      decryptClientConnectionToken(legacy.encryptedBlob, afterEnv, legacy.encryptionKeyId)
    ).toThrow(DecryptionFailedError);
  });

  it('ROTATION TRANSITION: a row written under the previous key decrypts via the secondary slot', () => {
    // 1. Row written while KEY_B was the (then) dedicated key.
    const written = encryptClientConnectionToken(PLAINTEXT, { [DEDICATED]: KEY_B });
    // 2. Operator rotates: KEY_A is the new dedicated key, KEY_B kept as the
    //    same-domain secondary. The old row still decrypts — via the secondary.
    const rotationEnv = { [DEDICATED]: KEY_A, [SECONDARY]: KEY_B };
    expect(decryptClientConnectionToken(written.encryptedBlob, rotationEnv)).toBe(PLAINTEXT);
    // …and with the dedicated hint, the new key is tried first but the secondary
    // still catches it.
    expect(
      decryptClientConnectionToken(written.encryptedBlob, rotationEnv, written.encryptionKeyId)
    ).toBe(PLAINTEXT);
  });

  it('both-present ordering: dedicated- and secondary-key blobs each decrypt', () => {
    const env = { [DEDICATED]: KEY_A, [SECONDARY]: KEY_B };
    const dedicatedBlob = encryptClientConnectionToken(PLAINTEXT, { [DEDICATED]: KEY_A });
    const secondaryBlob = encryptClientConnectionToken(PLAINTEXT, { [DEDICATED]: KEY_B });
    expect(decryptClientConnectionToken(dedicatedBlob.encryptedBlob, env)).toBe(PLAINTEXT);
    expect(decryptClientConnectionToken(secondaryBlob.encryptedBlob, env)).toBe(PLAINTEXT);
  });

  it('mislabeled hint still decrypts (hint only orders attempts, never gates them)', () => {
    const env = { [DEDICATED]: KEY_A, [SECONDARY]: KEY_B };
    const enc = encryptClientConnectionToken(PLAINTEXT, env); // truly dedicated (KEY_A)
    // Carry the legacy hint, or no hint at all — still decrypts via KEY_A.
    expect(decryptClientConnectionToken(enc.encryptedBlob, env, DEFAULT_ENCRYPTION_KEY_ID)).toBe(
      PLAINTEXT
    );
    expect(decryptClientConnectionToken(enc.encryptedBlob, env)).toBe(PLAINTEXT);
  });

  it('tamper: a mutated blob fails the GCM auth tag under every configured key', () => {
    const env = { [DEDICATED]: KEY_A, [SECONDARY]: KEY_B };
    const enc = encryptClientConnectionToken(PLAINTEXT, env);
    const raw = Buffer.from(enc.encryptedBlob, 'base64');
    const last = raw.length - 1;
    raw[last] = (raw[last] ?? 0) ^ 0xff; // flip a ciphertext byte
    const tampered = raw.toString('base64');
    expect(() => decryptClientConnectionToken(tampered, env, enc.encryptionKeyId)).toThrow(
      DecryptionFailedError
    );
  });

  it('wrong-key: a blob from a key in NEITHER configured slot fails', () => {
    const enc = encryptClientConnectionToken(PLAINTEXT, { [DEDICATED]: KEY_C }); // encrypted with C
    const decEnv = { [DEDICATED]: KEY_A, [SECONDARY]: KEY_B }; // C absent
    expect(() =>
      decryptClientConnectionToken(enc.encryptedBlob, decEnv, enc.encryptionKeyId)
    ).toThrow(DecryptionFailedError);
  });

  it('IRREVERSIBILITY CAVEAT: a dedicated row does NOT decrypt once the dedicated key is unset', () => {
    // After re-encryption, rows are bound to the dedicated key. Unsetting it
    // (no key configured) hard-fails — this is exactly why rollback is
    // restore-from-backup, not unset.
    const enc = encryptClientConnectionToken(PLAINTEXT, { [DEDICATED]: KEY_A });
    expect(enc.encryptionKeyId).toBe(CLIENT_CONNECTIONS_DEDICATED_KEY_ID);
    expect(() => decryptClientConnectionToken(enc.encryptedBlob, {}, enc.encryptionKeyId)).toThrow(
      InvalidEncryptionKeyError
    );
  });

  it('malformed blob propagates immediately (not masked behind the key fallback)', () => {
    const env = { [DEDICATED]: KEY_A, [SECONDARY]: KEY_B };
    expect(() => decryptClientConnectionToken('AAAA', env, DEFAULT_ENCRYPTION_KEY_ID)).toThrow(
      DecryptionFailedError
    );
  });
});
