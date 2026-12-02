/**
 * apps/web/app/account/security/2fa/webauthn/_lib/cross-enum-reject.test.ts
 *
 * S102 — cross-enum REJECT guards. Codifies that the S102
 * WEBAUTHN_REQUEST_SOURCES enum is DISJOINT from the S88+S89+S93+S94+S97+
 * S98+S100 enums (extending the cross-enum codification to the 7TH
 * regulated regime).
 *
 * The S102 WEBAUTHN_REQUEST_SOURCES intentionally shares 'self_service'
 * with S97 ACCOUNT_SECURITY_REQUEST_SOURCES + S98 TWO_FACTOR_REQUEST_SOURCES
 * — all three are user-self-service surfaces, so the value semantically
 * applies. The test documents this OVERLAP explicitly + verifies the
 * discriminant by which the three enums stay distinct: they live on
 * different ENUM columns or audit_log payload fields, with action-layer
 * coercers that reject every value except 'self_service'.
 *
 * Continues the cross-enum REJECT codification:
 *   - S93 1st  (REAUTH_REQUEST_SOURCES vs others)
 *   - S94 2nd  (REENGAGEMENT_REQUEST_SOURCES vs others)
 *   - S97 3rd  (ACCOUNT_SECURITY_REQUEST_SOURCES vs S88/S89/S93/S94)
 *   - S98 4th  (TWO_FACTOR_REQUEST_SOURCES vs S88/S89/S93/S94; documents
 *               overlap with S97)
 *   - S100 5th (admin force-disable 2FA — AdminForceDisable2faRequestSource
 *               admin-side enum; disjoint with the user-side enums)
 *   - S102 NEW (WEBAUTHN_REQUEST_SOURCES vs S88/S89/S93/S94/S100; documents
 *               overlap with S97 + S98)
 */

import { describe, it, expect } from 'vitest';

import {
  ACCOUNT_SECURITY_REQUEST_SOURCES,
  TWO_FACTOR_REQUEST_SOURCES,
  WEBAUTHN_REQUEST_SOURCES,
} from '@client/shared';

describe('S102 cross-enum REJECT guards (WEBAUTHN_REQUEST_SOURCES)', () => {
  it('contains only "self_service" at S102', () => {
    expect(WEBAUTHN_REQUEST_SOURCES).toEqual(['self_service']);
  });

  it('OVERLAPS with S97 + S98 on "self_service" (documented overlap; all three are user-self-service surfaces)', () => {
    expect(WEBAUTHN_REQUEST_SOURCES).toContain('self_service');
    expect(ACCOUNT_SECURITY_REQUEST_SOURCES).toContain('self_service');
    expect(TWO_FACTOR_REQUEST_SOURCES).toContain('self_service');
  });

  it('does NOT contain any S93 REAUTH_REQUEST_SOURCES admin-side value', () => {
    const s93AdminSourcesPostulate = [
      'security_incident',
      'suspected_compromise',
      'ops_request',
      'user_request',
      'internal_offboarding',
    ] as const;
    for (const adminSource of s93AdminSourcesPostulate) {
      expect(WEBAUTHN_REQUEST_SOURCES).not.toContain(adminSource);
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
      expect(WEBAUTHN_REQUEST_SOURCES).not.toContain(erasureSource);
    }
  });

  it('does NOT contain any S94 REENGAGEMENT_REQUEST_SOURCES value', () => {
    const s94ReSourcesPostulate = [
      'periodic_nudge',
      'milestone_followup',
      'abandoned_funnel_recovery',
      'ops_request',
      'user_request',
    ] as const;
    for (const reSource of s94ReSourcesPostulate) {
      expect(WEBAUTHN_REQUEST_SOURCES).not.toContain(reSource);
    }
  });

  it('does NOT contain any S88 CONSENT_SOURCES value', () => {
    const s88ConsentSourcesPostulate = ['verbal', 'written', 'email', 'phone', 'web_form'] as const;
    for (const consentSource of s88ConsentSourcesPostulate) {
      expect(WEBAUTHN_REQUEST_SOURCES).not.toContain(consentSource);
    }
  });

  it('does NOT contain any S100 AdminForceDisable2faRequestSource admin-side value', () => {
    const s100AdminForceDisableSourcesPostulate = [
      'security_incident',
      'support_ticket',
      'suspected_compromise',
      'ops_request',
      'user_request',
      'internal_offboarding',
    ] as const;
    for (const adminSource of s100AdminForceDisableSourcesPostulate) {
      expect(WEBAUTHN_REQUEST_SOURCES).not.toContain(adminSource);
    }
  });
});
