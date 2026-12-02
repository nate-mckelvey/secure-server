/**
 * packages/shared/src/webauthn.test.ts
 *
 * S102 — Tests for the @client/shared/webauthn wrapper. The underlying
 * cryptography is owned + tested by @simplewebauthn/server; here we
 * exercise the wrapper's behavior (config resolution, max-credentials
 * enforcement, RP_ID/origin env override, registration-options JSON
 * shape, and the verify result discriminated outcomes).
 *
 * verify paths are mocked because synthesizing real signed attestation /
 * assertion responses requires a hardware authenticator. The wrapper is
 * a thin layer; the integration test surface lives at the Server Action +
 * E2E test layer (Wave 3/4).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock ONLY the two verify functions. generateRegistrationOptions +
// generateAuthenticationOptions remain real so we can assert on the
// JSON shape they return (they're pure modulo CSPRNG).
vi.mock('@simplewebauthn/server', async (importOriginal) => {
  type SimpleWebauthnModule = typeof simplewebauthn;
  const actual = await importOriginal<SimpleWebauthnModule>();
  return {
    ...actual,
    verifyRegistrationResponse: vi.fn(),
    verifyAuthenticationResponse: vi.fn(),
  };
});

import * as simplewebauthn from '@simplewebauthn/server';

import {
  MAX_ACTIVE_WEBAUTHN_CREDENTIALS_PER_USER,
  WEBAUTHN_AUDIT_ACTIONS,
  WEBAUTHN_ENROLL_VERIFY_MAX_PER_HOUR,
  WEBAUTHN_REQUEST_SOURCES,
  WEBAUTHN_RP_NAME,
  WEBAUTHN_SIGNIN_VERIFY_MAX_PER_HOUR,
  WEBAUTHN_VERIFY_RATE_WINDOW_SECONDS,
  WebauthnCounterRollbackError,
  WebauthnMaxCredentialsError,
  WebauthnVerificationError,
  generateAuthenticationOptionsForUser,
  generateRegistrationOptionsForUser,
  getWebauthnOrigin,
  getWebauthnRpId,
  verifyAuthenticationResponseFromUser,
  verifyRegistrationResponseFromUser,
} from './webauthn';

describe('@client/shared/webauthn', () => {
  beforeEach(() => {
    delete process.env.WEBAUTHN_RP_ID;
    delete process.env.WEBAUTHN_ORIGIN;
    vi.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // Config resolution
  // -------------------------------------------------------------------------

  describe('config resolution', () => {
    it('defaults RP_ID to portal.example.com', () => {
      expect(getWebauthnRpId()).toBe('portal.example.com');
    });

    it('honors WEBAUTHN_RP_ID env override', () => {
      process.env.WEBAUTHN_RP_ID = 'localhost';
      expect(getWebauthnRpId()).toBe('localhost');
    });

    it('defaults origin to https://<RP_ID>', () => {
      expect(getWebauthnOrigin()).toBe('https://portal.example.com');
    });

    it('honors WEBAUTHN_ORIGIN env override', () => {
      process.env.WEBAUTHN_ORIGIN = 'http://localhost:3000';
      expect(getWebauthnOrigin()).toBe('http://localhost:3000');
    });

    it('combines RP_ID override into the default origin', () => {
      process.env.WEBAUTHN_RP_ID = 'staging.example.com';
      expect(getWebauthnOrigin()).toBe('https://staging.example.com');
    });

    it('trims whitespace in env overrides + rejects empty strings', () => {
      process.env.WEBAUTHN_RP_ID = '  ';
      expect(getWebauthnRpId()).toBe('portal.example.com');
      process.env.WEBAUTHN_RP_ID = '  custom.example.com  ';
      expect(getWebauthnRpId()).toBe('custom.example.com');
    });
  });

  // -------------------------------------------------------------------------
  // Named constants
  // -------------------------------------------------------------------------

  describe('exported constants', () => {
    it('publishes rate-limit budgets per S102 codification', () => {
      expect(WEBAUTHN_ENROLL_VERIFY_MAX_PER_HOUR).toBe(5);
      expect(WEBAUTHN_SIGNIN_VERIFY_MAX_PER_HOUR).toBe(10);
      expect(WEBAUTHN_VERIFY_RATE_WINDOW_SECONDS).toBe(3600);
    });

    it('caps active credentials at 5 (Q3 sign-off)', () => {
      expect(MAX_ACTIVE_WEBAUTHN_CREDENTIALS_PER_USER).toBe(5);
    });

    it('exposes audit-action namespace shape', () => {
      expect(WEBAUTHN_AUDIT_ACTIONS.enrolled).toBe('user.two_factor_webauthn.enrolled');
      expect(WEBAUTHN_AUDIT_ACTIONS.verified).toBe('user.two_factor_webauthn.verified');
      expect(WEBAUTHN_AUDIT_ACTIONS.counter_rollback_detected).toBe(
        'user.two_factor_webauthn.counter_rollback_detected'
      );
      // Namespace prefix is consistent across all keys.
      for (const v of Object.values(WEBAUTHN_AUDIT_ACTIONS)) {
        expect(v.startsWith('user.two_factor_webauthn.')).toBe(true);
      }
    });

    it('exposes request_source enum with only self_service', () => {
      expect(WEBAUTHN_REQUEST_SOURCES).toEqual(['self_service']);
    });

    it('uses Client Portal as RP_NAME', () => {
      expect(WEBAUTHN_RP_NAME).toBe('Client Portal');
    });
  });

  // -------------------------------------------------------------------------
  // generateRegistrationOptionsForUser (real lib call; pure modulo CSPRNG)
  // -------------------------------------------------------------------------

  describe('generateRegistrationOptionsForUser', () => {
    it('returns options for a fresh-enrollment user with no existing credentials', async () => {
      const opts = await generateRegistrationOptionsForUser({
        userId: 42,
        userName: 'alice@example.com',
        existingCredentials: [],
      });
      expect(opts.rp.id).toBe('portal.example.com');
      expect(opts.rp.name).toBe('Client Portal');
      expect(opts.user.name).toBe('alice@example.com');
      // user.id is base64url of the stringified userId.
      const decoded = Buffer.from(opts.user.id, 'base64url').toString('utf8');
      expect(decoded).toBe('42');
      expect(opts.excludeCredentials).toEqual([]);
      // Authenticator selection: residentKey 'preferred' + userVerification 'preferred' default
      expect(opts.authenticatorSelection?.userVerification).toBe('preferred');
      // Algorithm allowlist: ES256 + RS256
      const algIds = (opts.pubKeyCredParams ?? []).map((p) => p.alg);
      expect(algIds).toContain(-7);
      expect(algIds).toContain(-257);
    });

    it('passes existingCredentials through to excludeCredentials with transports', async () => {
      const opts = await generateRegistrationOptionsForUser({
        userId: 1,
        userName: 'bob@example.com',
        existingCredentials: [
          { credentialId: 'cred-A', transports: ['usb', 'nfc'] },
          { credentialId: 'cred-B' },
        ],
      });
      expect(opts.excludeCredentials).toHaveLength(2);
      expect(opts.excludeCredentials?.[0]).toMatchObject({
        id: 'cred-A',
        transports: ['usb', 'nfc'],
      });
      expect(opts.excludeCredentials?.[1]?.id).toBe('cred-B');
    });

    it('throws WebauthnMaxCredentialsError when at the per-user cap', async () => {
      const existing = Array.from({ length: 5 }, (_, i) => ({
        credentialId: `cred-${i}`,
      }));
      await expect(
        generateRegistrationOptionsForUser({
          userId: 1,
          userName: 'cap@example.com',
          existingCredentials: existing,
        })
      ).rejects.toBeInstanceOf(WebauthnMaxCredentialsError);
    });

    it('honors WEBAUTHN_RP_ID env override at call time (dev/test path)', async () => {
      process.env.WEBAUTHN_RP_ID = 'localhost';
      const opts = await generateRegistrationOptionsForUser({
        userId: 1,
        userName: 'dev@example.com',
        existingCredentials: [],
      });
      expect(opts.rp.id).toBe('localhost');
    });

    it('respects explicit userVerification override (required)', async () => {
      const opts = await generateRegistrationOptionsForUser({
        userId: 1,
        userName: 'strict@example.com',
        existingCredentials: [],
        userVerification: 'required',
      });
      expect(opts.authenticatorSelection?.userVerification).toBe('required');
    });
  });

  // -------------------------------------------------------------------------
  // verifyRegistrationResponseFromUser (mocked verify)
  // -------------------------------------------------------------------------

  describe('verifyRegistrationResponseFromUser', () => {
    it('returns ok with extracted credential parts when lib returns verified=true', async () => {
      const mockPublicKey = new Uint8Array([1, 2, 3, 4]);
      vi.mocked(simplewebauthn.verifyRegistrationResponse).mockResolvedValueOnce({
        verified: true,
        registrationInfo: {
          fmt: 'packed',
          aaguid: 'aaguid-X',
          credential: {
            id: 'cred-abc-123',
            publicKey: mockPublicKey,
            counter: 0,
            transports: ['usb'],
          },
          credentialType: 'public-key',
          attestationObject: new Uint8Array([]),
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: 'https://portal.example.com',
          rpID: 'portal.example.com',
        },
      } as Awaited<ReturnType<typeof simplewebauthn.verifyRegistrationResponse>>);

      const result = await verifyRegistrationResponseFromUser({
        expectedChallenge: 'challenge-X',
        response: {} as never,
      });

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.credentialId).toBe('cred-abc-123');
        expect(result.publicKey).toEqual(mockPublicKey);
        expect(result.counter).toBe(0);
        expect(result.transports).toEqual(['usb']);
        expect(result.aaguid).toBe('aaguid-X');
      }
    });

    it('returns failure with reason=not_verified on verified=false', async () => {
      vi.mocked(simplewebauthn.verifyRegistrationResponse).mockResolvedValueOnce({
        verified: false,
      } as Awaited<ReturnType<typeof simplewebauthn.verifyRegistrationResponse>>);

      const result = await verifyRegistrationResponseFromUser({
        expectedChallenge: 'X',
        response: {} as never,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('not_verified');
      }
    });

    it('returns failure when the underlying lib throws (challenge mismatch etc)', async () => {
      vi.mocked(simplewebauthn.verifyRegistrationResponse).mockRejectedValueOnce(
        new Error('challenge mismatch')
      );
      const result = await verifyRegistrationResponseFromUser({
        expectedChallenge: 'X',
        response: {} as never,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain('challenge mismatch');
      }
    });

    it('passes through expectedOrigin + expectedRPID overrides to the lib', async () => {
      vi.mocked(simplewebauthn.verifyRegistrationResponse).mockResolvedValueOnce({
        verified: false,
      } as Awaited<ReturnType<typeof simplewebauthn.verifyRegistrationResponse>>);

      await verifyRegistrationResponseFromUser({
        expectedChallenge: 'X',
        response: {} as never,
        expectedOrigin: 'https://custom.example.com',
        expectedRPID: 'custom.example.com',
      });

      expect(simplewebauthn.verifyRegistrationResponse).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedOrigin: 'https://custom.example.com',
          expectedRPID: 'custom.example.com',
        })
      );
    });
  });

  // -------------------------------------------------------------------------
  // Authentication flow
  // -------------------------------------------------------------------------

  describe('generateAuthenticationOptionsForUser', () => {
    it('passes allowedCredentials through and resolves rpId at call time', async () => {
      const opts = await generateAuthenticationOptionsForUser({
        allowedCredentials: [{ credentialId: 'cred-1', transports: ['internal'] }],
      });
      expect(opts.rpId).toBe('portal.example.com');
      // The lib auto-injects type: 'public-key' onto each descriptor; we only
      // assert the parts we control.
      expect(opts.allowCredentials).toHaveLength(1);
      expect(opts.allowCredentials?.[0]).toMatchObject({
        id: 'cred-1',
        transports: ['internal'],
      });
      expect(opts.userVerification).toBe('preferred');
    });

    it('passes empty allowedCredentials through (user picks among any enrolled)', async () => {
      const opts = await generateAuthenticationOptionsForUser({
        allowedCredentials: [],
      });
      expect(opts.allowCredentials).toEqual([]);
    });
  });

  describe('verifyAuthenticationResponseFromUser', () => {
    it('returns ok with newCounter on verified=true', async () => {
      vi.mocked(simplewebauthn.verifyAuthenticationResponse).mockResolvedValueOnce({
        verified: true,
        authenticationInfo: {
          credentialID: 'cred-1',
          newCounter: 42,
          userVerified: true,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: 'https://portal.example.com',
          rpID: 'portal.example.com',
        },
      });

      const result = await verifyAuthenticationResponseFromUser({
        expectedChallenge: 'X',
        response: {} as never,
        credential: {
          credentialId: 'cred-1',
          publicKey: new Uint8Array([1, 2]),
          counter: 0,
        },
      });

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.newCounter).toBe(42);
        expect(result.userVerified).toBe(true);
      }
    });

    it('returns failure on verified=false', async () => {
      vi.mocked(simplewebauthn.verifyAuthenticationResponse).mockResolvedValueOnce({
        verified: false,
        authenticationInfo: {
          credentialID: 'cred-1',
          newCounter: 0,
          userVerified: false,
          credentialDeviceType: 'singleDevice',
          credentialBackedUp: false,
          origin: 'https://portal.example.com',
          rpID: 'portal.example.com',
        },
      });

      const result = await verifyAuthenticationResponseFromUser({
        expectedChallenge: 'X',
        response: {} as never,
        credential: {
          credentialId: 'cred-1',
          publicKey: new Uint8Array([1, 2]),
          counter: 0,
        },
      });
      expect(result.ok).toBe(false);
    });

    it('returns failure when the lib throws (replay / signature error)', async () => {
      vi.mocked(simplewebauthn.verifyAuthenticationResponse).mockRejectedValueOnce(
        new Error('signature verification failed')
      );
      const result = await verifyAuthenticationResponseFromUser({
        expectedChallenge: 'X',
        response: {} as never,
        credential: {
          credentialId: 'cred-1',
          publicKey: new Uint8Array([1, 2]),
          counter: 0,
        },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain('signature verification failed');
      }
    });

    it('passes the stored credential publicKey + counter to the lib verbatim', async () => {
      vi.mocked(simplewebauthn.verifyAuthenticationResponse).mockResolvedValueOnce({
        verified: false,
        authenticationInfo: {} as never,
      });
      const pk = new Uint8Array([9, 8, 7]);
      await verifyAuthenticationResponseFromUser({
        expectedChallenge: 'X',
        response: {} as never,
        credential: {
          credentialId: 'cred-Z',
          publicKey: pk,
          counter: 100,
          transports: ['nfc'],
        },
      });
      // The wrapper slices the publicKey to satisfy the lib's Uint8Array<ArrayBuffer>
      // type — so we assert bytewise equality, not reference equality.
      const callArg = vi.mocked(simplewebauthn.verifyAuthenticationResponse).mock.calls[0]?.[0];
      expect(callArg?.credential.id).toBe('cred-Z');
      expect(callArg?.credential.counter).toBe(100);
      expect(callArg?.credential.transports).toEqual(['nfc']);
      expect(Array.from(callArg?.credential.publicKey ?? [])).toEqual([9, 8, 7]);
    });
  });

  // -------------------------------------------------------------------------
  // Typed errors
  // -------------------------------------------------------------------------

  describe('typed errors', () => {
    it('WebauthnCounterRollbackError carries both counter values + descriptive message', () => {
      const err = new WebauthnCounterRollbackError(10, 5);
      expect(err.storedCounter).toBe(10);
      expect(err.submittedCounter).toBe(5);
      expect(err.name).toBe('WebauthnCounterRollbackError');
      expect(err.message).toContain('rollback');
      expect(err.message).toContain('stored=10');
      expect(err.message).toContain('submitted=5');
    });

    it('WebauthnMaxCredentialsError carries the cap', () => {
      const err = new WebauthnMaxCredentialsError(5);
      expect(err.maxAllowed).toBe(5);
      expect(err.name).toBe('WebauthnMaxCredentialsError');
      expect(err.message).toContain('5');
    });

    it('WebauthnVerificationError surfaces the supplied message + name', () => {
      const err = new WebauthnVerificationError('bad signature');
      expect(err.name).toBe('WebauthnVerificationError');
      expect(err.message).toBe('bad signature');
    });
  });
});
