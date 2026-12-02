/**
 * client-connection-vault-guard.test.ts — S294
 *
 * A durable, permanent regression GUARD for the client-connection token vault,
 * in the spirit of the write-safety + date-time-bomb guards. It pins the two
 * load-bearing properties of the S294 fallback-removal:
 *
 *   1. BLAST-RADIUS ISOLATION (source invariant): the vault decrypt path no
 *      longer references the 2FA `TOTP_ENCRYPTION_KEY` env var in ANY form — the
 *      cross-domain borrow that S294 removed must never silently return (e.g. a
 *      future "graceful fallback" refactor reaching back across domains). A
 *      compromise of one vault's key can no longer expose the other's.
 *   2. SAME-DOMAIN SECONDARY (source + behavioral invariant): the dedicated key
 *      is MANDATORY and the only primary, and the rotation transition is served
 *      by a same-domain CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY slot — not a
 *      borrow.
 *
 * Plus the reusable read-only integrity predicate
 * (`acceptableClientConnectionKeyIds` / `isAcceptableClientConnectionKeyId`)
 * that the prod integrity check (packages/db/verify-client-connections-keyid.ts)
 * shares — asserted here so the predicate's contract is pinned independent of
 * any DB.
 *
 * The source scan reads NO live clock and NO env — it is deterministic and can
 * never itself become a time-bomb. The scanner is a PURE function exercised by
 * self-tests with synthetic source (a "planted" cross-domain reference is only
 * ever an in-memory string, never a real file the live scan would flag).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

import {
  CLIENT_CONNECTIONS_DEDICATED_KEY_ID,
  CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV,
  CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY_ENV,
  CLIENT_CONNECTIONS_SECONDARY_KEY_ID,
  acceptableClientConnectionKeyIds,
  decryptClientConnectionToken,
  encryptClientConnectionToken,
  isAcceptableClientConnectionKeyId,
  isClientConnectionsVaultConfigured,
  resolveClientConnectionsEncryptionKey,
} from './client-connection-crypto';
import { DEFAULT_ENCRYPTION_KEY_ID, InvalidEncryptionKeyError, encrypt } from './encryption';

/**
 * The production modules that make up the vault encrypt/decrypt path. Neither
 * may reference the cross-domain 2FA key env var.
 */
const VAULT_PATH_MODULES = ['client-connection-crypto.ts'] as const;

/** The cross-domain env var the vault must NOT borrow (the S294 removal). */
const CROSS_DOMAIN_KEY_ENV = ['TOTP', 'ENCRYPTION', 'KEY'].join('_');

/** PURE scanner — true iff `source` references the cross-domain 2FA key env var. */
function referencesCrossDomainKey(source: string): boolean {
  return source.includes(CROSS_DOMAIN_KEY_ENV);
}

function readModule(name: string): string {
  return readFileSync(join(__dirname, name), 'utf8');
}

describe('client-connection vault guard — blast-radius isolation (S294)', () => {
  it('no vault-path module references the cross-domain 2FA key env var', () => {
    const offenders: string[] = [];
    for (const name of VAULT_PATH_MODULES) {
      const src = readModule(name);
      // Sanity: the file actually loaded (guards against a typo'd path silently
      // scanning an empty string → vacuously green).
      expect(src.length, `${name} read empty — fix the guard's path`).toBeGreaterThan(200);
      if (referencesCrossDomainKey(src)) offenders.push(name);
    }
    expect(
      offenders,
      offenders.length === 0
        ? ''
        : `Vault decrypt path references the cross-domain 2FA key env var again ` +
            `(${CROSS_DOMAIN_KEY_ENV}) — the S294 blast-radius isolation was undone. ` +
            `The dedicated key is mandatory; use the same-domain ` +
            `${CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY_ENV} slot for rotation, never a borrow. ` +
            `Offending module(s): ${offenders.join(', ')}.`
    ).toEqual([]);
  });

  it('the crypto module DOES define the same-domain secondary slot', () => {
    const src = readModule('client-connection-crypto.ts');
    expect(src).toContain(CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY_ENV);
  });

  it('the scanner FLAGS a planted cross-domain reference and CLEARS clean source', () => {
    const planted = `const fallback = source['${CROSS_DOMAIN_KEY_ENV}'];`;
    expect(referencesCrossDomainKey(planted)).toBe(true);
    const clean = `const secondary = source[CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY_ENV];`;
    expect(referencesCrossDomainKey(clean)).toBe(false);
  });
});

describe('client-connection vault guard — dedicated key is mandatory (no borrow)', () => {
  const KEY = Buffer.alloc(32, 7).toString('base64');

  it('an env that only sets the 2FA key (not the dedicated key) is NOT configured', () => {
    // The old fallback env var is now inert for this vault.
    const totpOnly = { [CROSS_DOMAIN_KEY_ENV]: KEY };
    expect(isClientConnectionsVaultConfigured(totpOnly)).toBe(false);
    expect(() => resolveClientConnectionsEncryptionKey(totpOnly)).toThrow(
      InvalidEncryptionKeyError
    );
    expect(() => encryptClientConnectionToken('x', totpOnly)).toThrow(/is not set/);
  });

  it('decrypt hard-fails (InvalidEncryptionKeyError) when the dedicated key is unset', () => {
    const enc = encryptClientConnectionToken('tok', {
      [CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV]: KEY,
    });
    // Only the (now-ignored) 2FA env var present → no dedicated key → hard-fail,
    // NOT a DecryptionFailedError (we never even try a borrowed key).
    expect(() =>
      decryptClientConnectionToken(enc.encryptedBlob, { [CROSS_DOMAIN_KEY_ENV]: KEY })
    ).toThrow(InvalidEncryptionKeyError);
  });

  it('a legacy 2FA-key-encrypted blob can NO LONGER be decrypted (irreversibility)', () => {
    // Simulate a pre-S292 "default"-stamped row encrypted under the 2FA key,
    // using the low-level primitive (the vault encrypt path can't produce one).
    const totpKey = Buffer.from(KEY, 'base64');
    const legacy = encrypt({ plaintext: 'legacy-secret', key: totpKey });
    const dedicated = Buffer.alloc(32, 9).toString('base64');
    // With the borrow gone, the dedicated env cannot read it.
    expect(() =>
      decryptClientConnectionToken(
        legacy.encryptedBlob,
        { [CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV]: dedicated },
        legacy.encryptionKeyId
      )
    ).toThrow();
  });
});

describe('client-connection vault guard — read-only integrity predicate', () => {
  const DED = { [CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV]: Buffer.alloc(32, 7).toString('base64') };
  const DED_PLUS_SECONDARY = {
    ...DED,
    [CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY_ENV]: Buffer.alloc(32, 9).toString('base64'),
  };

  it('steady state: only the current dedicated id is acceptable', () => {
    expect(acceptableClientConnectionKeyIds(DED)).toEqual([CLIENT_CONNECTIONS_DEDICATED_KEY_ID]);
    expect(isAcceptableClientConnectionKeyId(CLIENT_CONNECTIONS_DEDICATED_KEY_ID, DED)).toBe(true);
  });

  it('the legacy "default" borrow id and null are NEVER acceptable', () => {
    expect(isAcceptableClientConnectionKeyId(DEFAULT_ENCRYPTION_KEY_ID, DED)).toBe(false);
    expect(isAcceptableClientConnectionKeyId(null, DED)).toBe(false);
    expect(isAcceptableClientConnectionKeyId(undefined, DED)).toBe(false);
    expect(isAcceptableClientConnectionKeyId('cc-dedicated-v2', DED)).toBe(false);
  });

  it('rotation window: the secondary id becomes acceptable only while a secondary key is set', () => {
    expect(isAcceptableClientConnectionKeyId(CLIENT_CONNECTIONS_SECONDARY_KEY_ID, DED)).toBe(false);
    expect(acceptableClientConnectionKeyIds(DED_PLUS_SECONDARY)).toEqual([
      CLIENT_CONNECTIONS_DEDICATED_KEY_ID,
      CLIENT_CONNECTIONS_SECONDARY_KEY_ID,
    ]);
    expect(
      isAcceptableClientConnectionKeyId(CLIENT_CONNECTIONS_SECONDARY_KEY_ID, DED_PLUS_SECONDARY)
    ).toBe(true);
  });
});
