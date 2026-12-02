/**
 * apps/web/app/account/security/_lib/cross-enum-reject.test.ts
 *
 * S97 — cross-enum REJECT guards. Codifies that the S97 user-self-service
 * request_source enum is DISJOINT from the S93 admin-side
 * REAUTH_REQUEST_SOURCES enum (and from S88/S89/S94 enums) — passing a
 * valid value from a different surface's enum to the S97 surface MUST be
 * rejected.
 *
 * The S97 action does NOT take a request_source from the form because
 * there's only one value ('self_service') and the surface is hard-coded.
 * But the enum constant is exported from @client/shared for future
 * cross-class observability — so we lock in the disjointness here.
 *
 * Continues the S93 cross-enum codification (1st), S94 cross-enum
 * codification (2nd → 3rd regimes), and S97 NEW cross-enum codification
 * (5th regime: user-self-service).
 */

import { describe, it, expect } from 'vitest';

import { ACCOUNT_SECURITY_REQUEST_SOURCES, ACCOUNT_SECURITY_TOKEN_KINDS } from '@client/shared';

describe('S97 cross-enum REJECT guards', () => {
  describe('ACCOUNT_SECURITY_REQUEST_SOURCES vs admin-side REAUTH_REQUEST_SOURCES (S93)', () => {
    it('contains only "self_service" at S97', () => {
      expect(ACCOUNT_SECURITY_REQUEST_SOURCES).toEqual(['self_service']);
    });

    it('does NOT contain any S93 admin-side value', () => {
      const s93AdminSourcesPostulate = [
        'security_incident',
        'suspected_compromise',
        'ops_request',
        'user_request',
        'internal_offboarding',
      ] as const;
      for (const adminSource of s93AdminSourcesPostulate) {
        expect(ACCOUNT_SECURITY_REQUEST_SOURCES).not.toContain(adminSource);
      }
    });

    it('does NOT contain any S89 ERASURE_REQUEST_SOURCES value', () => {
      const s89ErasureSourcesPostulate = [
        'user_request',
        'gdpr_erasure',
        'ccpa_deletion',
        'internal_offboarding',
        'ops_cleanup',
      ] as const;
      for (const erasureSource of s89ErasureSourcesPostulate) {
        expect(ACCOUNT_SECURITY_REQUEST_SOURCES).not.toContain(erasureSource);
      }
    });

    it('does NOT contain any S94 REENGAGEMENT_REQUEST_SOURCES value', () => {
      const s94ReengagementSourcesPostulate = [
        'periodic_nudge',
        'milestone_followup',
        'abandoned_funnel_recovery',
        'ops_request',
        'user_request',
      ] as const;
      for (const reSource of s94ReengagementSourcesPostulate) {
        expect(ACCOUNT_SECURITY_REQUEST_SOURCES).not.toContain(reSource);
      }
    });

    it('does NOT contain any S88 CONSENT_SOURCES value', () => {
      const s88ConsentSourcesPostulate = [
        'verbal',
        'written',
        'email',
        'phone',
        'web_form',
      ] as const;
      for (const consentSource of s88ConsentSourcesPostulate) {
        expect(ACCOUNT_SECURITY_REQUEST_SOURCES).not.toContain(consentSource);
      }
    });
  });

  describe('ACCOUNT_SECURITY_TOKEN_KINDS — surface scope', () => {
    it('contains the S97 force-reauth + S98 2FA + S102 webauthn + S103 trusted-device kinds', () => {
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
  });
});
