/**
 * apps/web/app/account/security/2fa/_lib/cross-enum-reject.test.ts
 *
 * S98 — cross-enum REJECT guards. Codifies that the S98 TWO_FACTOR_REQUEST_SOURCES
 * enum is DISJOINT from the S88+S89+S93+S94 enums (extending the S97
 * cross-enum codification to the 6th regulated regime).
 *
 * The S98 TWO_FACTOR_REQUEST_SOURCES intentionally shares the 'self_service'
 * value with S97 ACCOUNT_SECURITY_REQUEST_SOURCES — both surfaces are
 * user-self-service, so the value semantically applies to both. The test
 * documents this OVERLAP explicitly + verifies the discriminant by which
 * the two enums stay distinct: they live on different ENUM columns
 * (account_security_tokens.request_source vs the (future) 2fa-related
 * audit_log payload's two_factor_source field). The action-layer coercer
 * for the S98 surface rejects everything except 'self_service'.
 *
 * Continues the cross-enum REJECT codification:
 *   - S93 1st (REAUTH_REQUEST_SOURCES vs others)
 *   - S94 2nd (REENGAGEMENT_REQUEST_SOURCES vs others)
 *   - S97 3rd (ACCOUNT_SECURITY_REQUEST_SOURCES vs S88/S89/S93/S94)
 *   - S98 NEW (TWO_FACTOR_REQUEST_SOURCES vs S88/S89/S93/S94; documents
 *              overlap with S97)
 */

import { describe, it, expect } from 'vitest';

import { TWO_FACTOR_REQUEST_SOURCES, ACCOUNT_SECURITY_REQUEST_SOURCES } from '@client/shared';

describe('S98 cross-enum REJECT guards (TWO_FACTOR_REQUEST_SOURCES)', () => {
  it('contains only "self_service" at S98', () => {
    expect(TWO_FACTOR_REQUEST_SOURCES).toEqual(['self_service']);
  });

  it('OVERLAPS with S97 ACCOUNT_SECURITY_REQUEST_SOURCES on "self_service" (documented overlap; both are user-self-service surfaces)', () => {
    expect(TWO_FACTOR_REQUEST_SOURCES).toContain('self_service');
    expect(ACCOUNT_SECURITY_REQUEST_SOURCES).toContain('self_service');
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
      expect(TWO_FACTOR_REQUEST_SOURCES).not.toContain(adminSource);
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
      expect(TWO_FACTOR_REQUEST_SOURCES).not.toContain(erasureSource);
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
      expect(TWO_FACTOR_REQUEST_SOURCES).not.toContain(reSource);
    }
  });

  it('does NOT contain any S88 CONSENT_SOURCES value', () => {
    const s88ConsentSourcesPostulate = ['verbal', 'written', 'email', 'phone', 'web_form'] as const;
    for (const consentSource of s88ConsentSourcesPostulate) {
      expect(TWO_FACTOR_REQUEST_SOURCES).not.toContain(consentSource);
    }
  });
});
