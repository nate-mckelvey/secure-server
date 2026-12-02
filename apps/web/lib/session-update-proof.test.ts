/**
 * apps/web/lib/session-update-proof.test.ts
 *
 * The proof that guards server-only session updates. LOAD-BEARING pins: only an
 * unexpired proof minted with the server secret, for exactly this user,
 * verifies.
 */

import { describe, expect, it } from 'vitest';

import {
  SESSION_UPDATE_PROOF_TTL_MS,
  mintSessionUpdateProof,
  verifySessionUpdateProof,
} from './session-update-proof';

const SECRET = 'test-secret';
const NOW = 1_800_000_000_000;

describe('session update proof', () => {
  it('verifies a fresh proof for the same user', () => {
    const proof = mintSessionUpdateProof(42, { now: NOW, secret: SECRET });
    expect(verifySessionUpdateProof(proof, '42', { now: NOW + 1000, secret: SECRET })).toBe(true);
  });

  it('rejects a proof for a different user', () => {
    const proof = mintSessionUpdateProof(42, { now: NOW, secret: SECRET });
    expect(verifySessionUpdateProof(proof, '43', { now: NOW, secret: SECRET })).toBe(false);
  });

  it('rejects an expired proof', () => {
    const proof = mintSessionUpdateProof(42, { now: NOW, secret: SECRET });
    const later = NOW + SESSION_UPDATE_PROOF_TTL_MS + 1;
    expect(verifySessionUpdateProof(proof, '42', { now: later, secret: SECRET })).toBe(false);
  });

  it('rejects a proof signed with another secret, or tampered with', () => {
    const proof = mintSessionUpdateProof(42, { now: NOW, secret: 'attacker-guess' });
    expect(verifySessionUpdateProof(proof, '42', { now: NOW, secret: SECRET })).toBe(false);
    const real = mintSessionUpdateProof(42, { now: NOW, secret: SECRET });
    const [, exp, mac] = real.split('.');
    const extended = `42.${Number(exp) + 3_600_000}.${mac}`;
    expect(verifySessionUpdateProof(extended, '42', { now: NOW, secret: SECRET })).toBe(false);
  });

  it.each([undefined, null, '', 'nope', 42, '42.1.2.3', {}])(
    'rejects malformed input %j without throwing',
    (bad) => {
      expect(verifySessionUpdateProof(bad, '42', { now: NOW, secret: SECRET })).toBe(false);
    }
  );

  it('rejects when there is no user on the token', () => {
    const proof = mintSessionUpdateProof(42, { now: NOW, secret: SECRET });
    expect(verifySessionUpdateProof(proof, undefined, { now: NOW, secret: SECRET })).toBe(false);
  });
});
