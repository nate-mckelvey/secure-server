/**
 * apps/web/app/account/security/2fa/email-otp/_lib/cross-enum-reject.test.ts
 *
 * S113 — cross-enum REJECT guards. 9TH regulated regime. Codifies that
 * EMAIL_OTP_REQUEST_SOURCES is DISJOINT from the S88+S89+S93+S94+S100
 * admin-side enums + documents OVERLAP with S97+S98+S102+S103+S105 user-
 * side enums on 'self_service' (FUNCTIONAL CLOSURE for the 2FA enrollment
 * class — N=5 class members all share the user-side 'self_service' value).
 *
 * Continues the cross-enum REJECT codification:
 *   - S93 1st, S94 2nd, S97 3rd, S98 4th, S100 5th (admin), S102 6th, S103 7th,
 *     S105 8th
 *   - S113 NEW (EMAIL_OTP_REQUEST_SOURCES vs S88/S89/S93/S94/S100;
 *               documents overlap with S97 + S98 + S102 + S103 + S105 on
 *               'self_service' — N=6 user-facing security surfaces all
 *               share the value)
 */

import { describe, it, expect } from 'vitest';

import {
  ACCOUNT_SECURITY_REQUEST_SOURCES,
  EMAIL_OTP_REQUEST_SOURCES,
  PUSH_REQUEST_SOURCES,
  TRUSTED_DEVICE_REQUEST_SOURCES,
  TWO_FACTOR_REQUEST_SOURCES,
  WEBAUTHN_REQUEST_SOURCES,
} from '@client/shared';

describe('S113 cross-enum REJECT guards (EMAIL_OTP_REQUEST_SOURCES)', () => {
  it('contains only "self_service" at S113', () => {
    expect(EMAIL_OTP_REQUEST_SOURCES).toEqual(['self_service']);
  });

  it('OVERLAPS with all 5 prior user-side enums on "self_service" (documented overlap)', () => {
    expect(EMAIL_OTP_REQUEST_SOURCES).toContain('self_service');
    expect(ACCOUNT_SECURITY_REQUEST_SOURCES).toContain('self_service');
    expect(TWO_FACTOR_REQUEST_SOURCES).toContain('self_service');
    expect(WEBAUTHN_REQUEST_SOURCES).toContain('self_service');
    expect(TRUSTED_DEVICE_REQUEST_SOURCES).toContain('self_service');
    expect(PUSH_REQUEST_SOURCES).toContain('self_service');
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
      expect(EMAIL_OTP_REQUEST_SOURCES).not.toContain(adminSource);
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
      expect(EMAIL_OTP_REQUEST_SOURCES).not.toContain(erasureSource);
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
      expect(EMAIL_OTP_REQUEST_SOURCES).not.toContain(reSource);
    }
  });

  it('does NOT contain any S88 CONSENT_SOURCES value', () => {
    const s88ConsentSourcesPostulate = ['verbal', 'written', 'email', 'phone', 'web_form'] as const;
    for (const consentSource of s88ConsentSourcesPostulate) {
      expect(EMAIL_OTP_REQUEST_SOURCES).not.toContain(consentSource);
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
      expect(EMAIL_OTP_REQUEST_SOURCES).not.toContain(adminSource);
    }
  });

  it('all 6 user-facing security surfaces share exactly one overlap value', () => {
    const allSix = new Set([
      ...EMAIL_OTP_REQUEST_SOURCES,
      ...ACCOUNT_SECURITY_REQUEST_SOURCES,
      ...TWO_FACTOR_REQUEST_SOURCES,
      ...WEBAUTHN_REQUEST_SOURCES,
      ...TRUSTED_DEVICE_REQUEST_SOURCES,
      ...PUSH_REQUEST_SOURCES,
    ]);
    expect(allSix).toEqual(new Set(['self_service']));
  });
});
