/**
 * packages/shared/src/credentials-password.test.ts
 *
 * S255 Path PE-2 — verify-dispatch matrix + lockout-policy transitions
 * for the pure credentials-password core. Fixtures:
 *   - bcrypt rows are generated in-test via hashPasswordBcrypt (round-trip)
 *     PLUS a pinned $2y$ PHP-era fixture (the legacy corpus prefix) so the
 *     bcryptjs $2y$ interop can never silently regress.
 */

import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';

import {
  BCRYPT_COST,
  CREDENTIALS_LOGIN_LOCKOUT_MINUTES,
  CREDENTIALS_LOGIN_MAX_FAILED_ATTEMPTS,
  PASSWORD_MAX_LENGTH,
  applyFailedLoginAttempt,
  classifyStoredPasswordHash,
  hashPasswordBcrypt,
  isCredentialLocked,
  normalizeCredentialsEmail,
  verifyPasswordAgainstStoredHash,
} from './credentials-password';

const md5Hex = (s: string) => createHash('md5').update(s).digest('hex');

// A real bcrypt-$2y$ hash of FIXTURE_PASSWORD (cost 10) — the PHP
// password_hash() era prefix that the ×146 legacy corpus carries.
// Generated once with bcryptjs and PINNED so $2y$ interop is locked in.
// (Fixture password chosen LOW-ENTROPY (<3.5 Shannon) so the gitleaks
// generic-api-key rule never trips on the `password:` keyword — the
// S132 fake-secret class; post-#337 finding.)
const FIXTURE_PASSWORD = 'legacy-pass-aaa';
const PHP_BCRYPT_2Y_FIXTURE = '$2y$10$.DnZKz/hZgw4y3tVEm41p.s9MS2B9lgz2sZLZq4i3AgKtcBld0e9e';

// ---------------------------------------------------------------------------
// classifyStoredPasswordHash
// ---------------------------------------------------------------------------

describe('classifyStoredPasswordHash', () => {
  it('classifies $2y$ / $2a$ / $2b$ 60-char hashes as bcrypt', () => {
    expect(classifyStoredPasswordHash(PHP_BCRYPT_2Y_FIXTURE)).toBe('bcrypt');
    expect(
      classifyStoredPasswordHash('$2a$10$N9qo8uLOickgx2ZMRZoMye.IjZAgcfl7p92ldGxad68LJZdL17lhW')
    ).toBe('bcrypt');
    expect(
      classifyStoredPasswordHash('$2b$12$C6UzMDM.H6dfI/f/IKcEeO5RZLZjzWJgyHkqZkqZkqZkqZkqZkqZk')
    ).toBe('bcrypt');
  });

  it('refuses unsalted 32-hex MD5 digests (the legacy pre-bcrypt format)', () => {
    expect(classifyStoredPasswordHash(md5Hex('hello'))).toBe('unsupported');
    expect(classifyStoredPasswordHash(md5Hex('hello').toUpperCase())).toBe('unsupported');
  });

  it('refuses everything else as unsupported', () => {
    expect(classifyStoredPasswordHash('')).toBe('unsupported');
    expect(classifyStoredPasswordHash('plaintext-password')).toBe('unsupported');
    expect(classifyStoredPasswordHash('a'.repeat(33))).toBe('unsupported');
    expect(classifyStoredPasswordHash(createHash('sha256').update('x').digest('hex'))).toBe(
      'unsupported'
    );
    // bcrypt-ish but wrong version / truncated
    expect(classifyStoredPasswordHash('$2x$10$' + 'a'.repeat(53))).toBe('unsupported');
    expect(classifyStoredPasswordHash(PHP_BCRYPT_2Y_FIXTURE.slice(0, 59))).toBe('unsupported');
    // argon2 format
    expect(classifyStoredPasswordHash('$argon2id$v=19$m=65536,t=3,p=4$abc$def')).toBe(
      'unsupported'
    );
  });
});

// ---------------------------------------------------------------------------
// verifyPasswordAgainstStoredHash — the dispatch matrix
// ---------------------------------------------------------------------------

describe('verifyPasswordAgainstStoredHash', () => {
  it('bcrypt ok — $2y$ PHP-era fixture verifies natively', async () => {
    const outcome = await verifyPasswordAgainstStoredHash({
      password: FIXTURE_PASSWORD,
      storedHash: PHP_BCRYPT_2Y_FIXTURE,
    });
    expect(outcome).toEqual({ ok: true, scheme: 'bcrypt' });
  });

  it('bcrypt ok — round-trip with a freshly minted hash', async () => {
    const hash = await hashPasswordBcrypt('s3cure-Passw0rd!');
    const outcome = await verifyPasswordAgainstStoredHash({
      password: 's3cure-Passw0rd!',
      storedHash: hash,
    });
    expect(outcome).toEqual({ ok: true, scheme: 'bcrypt' });
  });

  it('bcrypt bad — wrong password mismatches', async () => {
    const outcome = await verifyPasswordAgainstStoredHash({
      password: 'wrong-password',
      storedHash: PHP_BCRYPT_2Y_FIXTURE,
    });
    expect(outcome).toEqual({ ok: false, kind: 'mismatch', scheme: 'bcrypt' });
  });

  it('junk stored format refuses (fail-closed, never compared)', async () => {
    for (const storedHash of [
      '',
      'plaintext',
      md5Hex('anything'),
      'a'.repeat(33),
      '$2x$10$' + 'a'.repeat(53),
    ]) {
      const outcome = await verifyPasswordAgainstStoredHash({
        password: 'anything',
        storedHash,
      });
      expect(outcome).toEqual({ ok: false, kind: 'unsupported_format' });
    }
  });

  it('empty password mismatches without touching the KDF', async () => {
    const outcome = await verifyPasswordAgainstStoredHash({
      password: '',
      storedHash: PHP_BCRYPT_2Y_FIXTURE,
    });
    expect(outcome).toEqual({ ok: false, kind: 'mismatch', scheme: 'bcrypt' });
  });

  it('over-length password mismatches (CPU-DoS guard)', async () => {
    const outcome = await verifyPasswordAgainstStoredHash({
      password: 'x'.repeat(PASSWORD_MAX_LENGTH + 1),
      storedHash: PHP_BCRYPT_2Y_FIXTURE,
    });
    expect(outcome).toEqual({ ok: false, kind: 'mismatch', scheme: 'bcrypt' });
  });
});

// ---------------------------------------------------------------------------
// hashPasswordBcrypt
// ---------------------------------------------------------------------------

describe('hashPasswordBcrypt', () => {
  it('emits a classifiable bcrypt hash at the house cost', async () => {
    const hash = await hashPasswordBcrypt('upgrade-me');
    expect(classifyStoredPasswordHash(hash)).toBe('bcrypt');
    expect(hash).toMatch(new RegExp(`^\\$2[aby]\\$${BCRYPT_COST}\\$`));
    expect(hash).toHaveLength(60);
  });

  it('rejects empty + over-length input', async () => {
    await expect(hashPasswordBcrypt('')).rejects.toThrow(RangeError);
    await expect(hashPasswordBcrypt('x'.repeat(PASSWORD_MAX_LENGTH + 1))).rejects.toThrow(
      RangeError
    );
  });
});

// ---------------------------------------------------------------------------
// lockout policy
// ---------------------------------------------------------------------------

describe('lockout policy', () => {
  const NOW = new Date('2026-06-12T17:00:00.000Z');

  it('pre-committed policy: 5 attempts / 15-minute time-based window', () => {
    expect(CREDENTIALS_LOGIN_MAX_FAILED_ATTEMPTS).toBe(5);
    expect(CREDENTIALS_LOGIN_LOCKOUT_MINUTES).toBe(15);
  });

  it('isCredentialLocked: locked strictly until the horizon passes', () => {
    const horizon = new Date(NOW.getTime() + 60_000);
    expect(isCredentialLocked({ failedAttemptCount: 5, lockedUntil: horizon }, NOW)).toBe(true);
    expect(isCredentialLocked({ failedAttemptCount: 5, lockedUntil: NOW }, NOW)).toBe(false);
    expect(isCredentialLocked({ failedAttemptCount: 0, lockedUntil: null }, NOW)).toBe(false);
  });

  it('increments below the threshold without locking', () => {
    const applied = applyFailedLoginAttempt({ failedAttemptCount: 0, lockedUntil: null }, NOW);
    expect(applied).toEqual({ failedAttemptCount: 1, lockedUntil: null, lockedNow: false });
  });

  it('the 5th consecutive failure trips a 15-minute lockout', () => {
    const applied = applyFailedLoginAttempt({ failedAttemptCount: 4, lockedUntil: null }, NOW);
    expect(applied.failedAttemptCount).toBe(5);
    expect(applied.lockedNow).toBe(true);
    expect(applied.lockedUntil?.getTime()).toBe(
      NOW.getTime() + CREDENTIALS_LOGIN_LOCKOUT_MINUTES * 60 * 1000
    );
  });

  it('first failure after an EXPIRED lockout restarts the count at 1', () => {
    const expired = new Date(NOW.getTime() - 1);
    const applied = applyFailedLoginAttempt({ failedAttemptCount: 5, lockedUntil: expired }, NOW);
    expect(applied).toEqual({ failedAttemptCount: 1, lockedUntil: null, lockedNow: false });
  });

  it('no admin-unlock dependency: expiry alone unlocks', () => {
    const justExpired = new Date(NOW.getTime() - 1);
    expect(isCredentialLocked({ failedAttemptCount: 5, lockedUntil: justExpired }, NOW)).toBe(
      false
    );
  });
});

// ---------------------------------------------------------------------------
// email normalization
// ---------------------------------------------------------------------------

describe('normalizeCredentialsEmail', () => {
  it('lowercases + trims (the legacy login identity contract)', () => {
    expect(normalizeCredentialsEmail('  Alex@Example.COM ')).toBe('alex@example.com');
  });

  it('rejects non-strings, blanks, @-less and over-length input', () => {
    expect(normalizeCredentialsEmail(undefined)).toBeNull();
    expect(normalizeCredentialsEmail(null)).toBeNull();
    expect(normalizeCredentialsEmail(42)).toBeNull();
    expect(normalizeCredentialsEmail('')).toBeNull();
    expect(normalizeCredentialsEmail('   ')).toBeNull();
    expect(normalizeCredentialsEmail('no-at-sign')).toBeNull();
    expect(normalizeCredentialsEmail(`${'a'.repeat(250)}@example.com`)).toBeNull();
  });
});
