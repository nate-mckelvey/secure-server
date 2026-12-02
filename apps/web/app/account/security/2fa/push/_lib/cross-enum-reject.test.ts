/**
 * apps/web/app/account/security/2fa/push/_lib/cross-enum-reject.test.ts
 *
 * S105 — cross-enum REJECT guards. 8TH regulated regime. Codifies that
 * PUSH_REQUEST_SOURCES is DISJOINT from the S88+S89+S93+S94+S100 admin-side
 * enums + documents OVERLAP with S97 + S98 + S102 + S103 on 'self_service'.
 *
 * Continues the cross-enum REJECT codification:
 *   - S93 1st, S94 2nd, S97 3rd, S98 4th, S100 5th (admin), S102 6th, S103 7th
 *   - S105 NEW (PUSH_REQUEST_SOURCES vs S88/S89/S93/S94/S100;
 *               documents overlap with S97 + S98 + S102 + S103 on
 *               'self_service')
 */

import { describe, it, expect } from 'vitest';

import {
  ACCOUNT_SECURITY_REQUEST_SOURCES,
  PUSH_REQUEST_SOURCES,
  TRUSTED_DEVICE_REQUEST_SOURCES,
  TWO_FACTOR_REQUEST_SOURCES,
  WEBAUTHN_REQUEST_SOURCES,
} from '@client/shared';

describe('S105 cross-enum REJECT guards (PUSH_REQUEST_SOURCES)', () => {
  it('contains only "self_service" at S105', () => {
    expect(PUSH_REQUEST_SOURCES).toEqual(['self_service']);
  });

  it('OVERLAPS with S97 + S98 + S102 + S103 on "self_service" (documented overlap)', () => {
    expect(PUSH_REQUEST_SOURCES).toContain('self_service');
    expect(ACCOUNT_SECURITY_REQUEST_SOURCES).toContain('self_service');
    expect(TWO_FACTOR_REQUEST_SOURCES).toContain('self_service');
    expect(WEBAUTHN_REQUEST_SOURCES).toContain('self_service');
    expect(TRUSTED_DEVICE_REQUEST_SOURCES).toContain('self_service');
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
      expect(PUSH_REQUEST_SOURCES).not.toContain(adminSource);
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
      expect(PUSH_REQUEST_SOURCES).not.toContain(erasureSource);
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
      expect(PUSH_REQUEST_SOURCES).not.toContain(reSource);
    }
  });

  it('does NOT contain any S88 CONSENT_SOURCES value', () => {
    const s88ConsentSourcesPostulate = ['verbal', 'written', 'email', 'phone', 'web_form'] as const;
    for (const consentSource of s88ConsentSourcesPostulate) {
      expect(PUSH_REQUEST_SOURCES).not.toContain(consentSource);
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
      expect(PUSH_REQUEST_SOURCES).not.toContain(adminSource);
    }
  });

  it('all 5 user-facing security surfaces share exactly one overlap value', () => {
    const allFive = new Set([
      ...PUSH_REQUEST_SOURCES,
      ...ACCOUNT_SECURITY_REQUEST_SOURCES,
      ...TWO_FACTOR_REQUEST_SOURCES,
      ...WEBAUTHN_REQUEST_SOURCES,
      ...TRUSTED_DEVICE_REQUEST_SOURCES,
    ]);
    expect(allFive).toEqual(new Set(['self_service']));
  });
});
