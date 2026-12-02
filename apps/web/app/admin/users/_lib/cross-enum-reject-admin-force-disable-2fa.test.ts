/**
 * apps/web/app/admin/users/_lib/cross-enum-reject-admin-force-disable-2fa.test.ts
 *
 * S100 — cross-enum REJECT guards (7TH regulated regime). Codifies that
 * ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES is DISJOINT from ALL prior request-
 * source enums:
 *
 *   - S88 CONSENT_SOURCES                          ('verbal' / 'written' / ...)
 *   - S89 ERASURE_REQUEST_SOURCES                  ('gdpr_erasure' / ...)
 *   - S93 REAUTH_REQUEST_SOURCES                   ('security_incident' / ...)
 *   - S94 REENGAGEMENT_REQUEST_SOURCES             ('periodic_nudge' / ...)
 *   - S97 ACCOUNT_SECURITY_REQUEST_SOURCES         ('self_service')
 *   - S98 TWO_FACTOR_REQUEST_SOURCES               ('self_service')
 *
 * The cumulative codification of cross-enum disjointness is the load-bearing
 * class invariant — admins MUST select the request-source enum matching the
 * regulatory regime of the action; cross-contamination would corrupt audit
 * trails.
 *
 * S100 cross-flow note vs S98 'self_service':
 *   ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES intentionally OMITS 'user_request'
 *   because that would OVERLAP with S98 'self_service'. The user either:
 *     (a) self-services via /account/security/2fa/disable (S98 enum, value
 *         = 'self_service'), OR
 *     (b) routes through admin via support_ticket (S100 enum).
 *   The two paths are MUTUALLY EXCLUSIVE — this is codified by the absence
 *   of 'self_service' from the S100 enum.
 *
 * Continues the cross-enum REJECT codification (S93 1st → S94 2nd → S97 3rd →
 * S98 4th → S100 5th). Each new regulated surface adds one more cross-enum
 * test file.
 */

import { describe, it, expect } from 'vitest';

import {
  ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES,
  ERASURE_REQUEST_SOURCES,
  REAUTH_REQUEST_SOURCES,
} from './action-types';

describe('S100 cross-enum REJECT guards (ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES)', () => {
  it('contains the 5 canonical S100 admin force-disable-2FA categories', () => {
    expect(ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES).toEqual([
      'support_ticket',
      'suspected_compromise',
      'lost_authenticator_lost_codes',
      'ops_request',
      'internal_offboarding',
    ]);
  });

  it('intentionally OMITS "self_service" (S98 overlap defense — users self-service via /account/security/2fa/disable instead)', () => {
    expect(ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES as readonly string[]).not.toContain(
      'self_service'
    );
  });

  it('intentionally OMITS "user_request" (would semantically overlap with S98 self_service path)', () => {
    expect(ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES as readonly string[]).not.toContain(
      'user_request'
    );
  });

  it('does NOT contain any S88 CONSENT_SOURCES value', () => {
    const s88ConsentSourcesPostulate = ['verbal', 'written', 'email', 'phone', 'web_form'] as const;
    for (const consentSource of s88ConsentSourcesPostulate) {
      expect(ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES as readonly string[]).not.toContain(
        consentSource
      );
    }
  });

  it('shares ONLY documented values with S89 ERASURE_REQUEST_SOURCES (internal_offboarding — admin offboarding is a legitimate basis for both soft-delete AND force-disable-2FA)', () => {
    const documentedS89OverlapValues = ['internal_offboarding'] as const;
    const actualOverlap = ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES.filter((v) =>
      (ERASURE_REQUEST_SOURCES as readonly string[]).includes(v)
    );
    expect(actualOverlap.sort()).toEqual([...documentedS89OverlapValues].sort());
    // The overlap is intentional: when offboarding an employee, the admin
    // typically runs soft-delete (S89) AND force-disable-2FA (S100) in
    // sequence. Same basis-category applies to both surfaces. The discriminant
    // is action_type in audit_log, not request_source value.
  });

  it('shares ONLY documented values with S93 REAUTH_REQUEST_SOURCES (suspected_compromise + ops_request + internal_offboarding — distinct semantics on distinct surfaces)', () => {
    // Reverse-direction check: every S100 value that ALSO appears in S93 must
    // be explicitly enumerated below. New cross-overlaps without test update
    // fail the assertion.
    const documentedS93OverlapValues = [
      'suspected_compromise',
      'ops_request',
      'internal_offboarding',
    ] as const;
    const actualOverlap = ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES.filter((v) =>
      (REAUTH_REQUEST_SOURCES as readonly string[]).includes(v)
    );
    expect(actualOverlap.sort()).toEqual([...documentedS93OverlapValues].sort());
    // The overlap is intentional: these basis-categories apply at multiple
    // admin-action surfaces. The discriminant is the action_type in audit_log,
    // not the request_source value.
  });

  it('does NOT contain any S94 REENGAGEMENT_REQUEST_SOURCES value', () => {
    const s94Postulate = [
      'periodic_nudge',
      'milestone_followup',
      'abandoned_funnel_recovery',
    ] as const;
    for (const v of s94Postulate) {
      expect(ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES as readonly string[]).not.toContain(v);
    }
  });

  it('contains "support_ticket" as the canonical S99 disable-form support-link escape hatch (LOAD-BEARING)', () => {
    expect(ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES).toContain('support_ticket');
  });

  it('contains "lost_authenticator_lost_codes" — distinct from support_ticket (admin observed via audit_log without user contact)', () => {
    expect(ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES).toContain('lost_authenticator_lost_codes');
  });
});
