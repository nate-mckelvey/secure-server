/**
 * Unit coverage for the daily-audit-log-redaction handler pure exports.
 *
 * Pinned at S144 Path BU. Covers:
 *   - computeRedactionCutoff: deterministic offset
 *   - truncateErrorMessage: bound + marker
 *   - applyRedactionToRow: end-to-end transform via the rules registry
 */

import { describe, expect, it } from 'vitest';

import {
  AUDIT_LOG_REDACTION_RULES,
  REDACTED_AUDIT_REASON_MARKER,
  buildRedactedKeyMarker,
} from '@client/shared';

import {
  applyRedactionToRow,
  computeRedactionCutoff,
  truncateErrorMessage,
  REDACTION_BATCH_LIMIT,
  REDACTION_WINDOW_DAYS,
} from './daily-audit-log-redaction';

describe('REDACTION constants', () => {
  it('REDACTION_WINDOW_DAYS = 30 (matches schema-documented contract)', () => {
    expect(REDACTION_WINDOW_DAYS).toBe(30);
  });

  it('REDACTION_BATCH_LIMIT = 500 (matches S101 reengagement-sweep shape)', () => {
    expect(REDACTION_BATCH_LIMIT).toBe(500);
  });
});

describe('computeRedactionCutoff', () => {
  it('subtracts windowDays * 86400000 ms from now', () => {
    const now = new Date('2026-05-22T16:00:00.000Z');
    const cutoff = computeRedactionCutoff(now, 30);
    expect(cutoff.toISOString()).toBe('2026-04-22T16:00:00.000Z');
  });

  it('honors a smaller window (tests use 0 to include everything)', () => {
    const now = new Date('2026-05-22T16:00:00.000Z');
    const cutoff = computeRedactionCutoff(now, 0);
    expect(cutoff.getTime()).toBe(now.getTime());
  });
});

describe('truncateErrorMessage', () => {
  it('passes short messages through unchanged', () => {
    expect(truncateErrorMessage('hello')).toBe('hello');
  });

  it('truncates beyond 500 chars + appends (truncated) marker', () => {
    const long = 'x'.repeat(700);
    const out = truncateErrorMessage(long);
    expect(out.length).toBeLessThan(700);
    expect(out.endsWith('… (truncated)')).toBe(true);
    expect(out).toContain('xxxx');
  });

  it('handles null/undefined', () => {
    expect(truncateErrorMessage(null)).toBe('');
    expect(truncateErrorMessage(undefined)).toBe('');
  });
});

describe('applyRedactionToRow — end-to-end via rules registry', () => {
  const userImpersonationRule = AUDIT_LOG_REDACTION_RULES.find(
    (r) => r.prefix === 'admin.user_impersonation'
  )!;
  const adminCatchAll = AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'admin')!;
  const cronRule = AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'cron')!;

  it('redacts payload PII + replaces audit_reason for admin.user_impersonation', () => {
    const result = applyRedactionToRow(
      {
        id: 1,
        actionType: 'admin.user_impersonation',
        payloadJson: { email: 'target@example.com', name: 'Target User' },
        auditReason: 'Admin (founder@example.com) impersonated user 42',
      },
      userImpersonationRule
    );
    expect(result.anyMutation).toBe(true);
    expect(result.newPayloadJson).toMatchObject({
      email: buildRedactedKeyMarker('email'),
      name: buildRedactedKeyMarker('name'),
    });
    expect(result.newAuditReason).toBe(REDACTED_AUDIT_REASON_MARKER);
  });

  it('keeps payload but replaces audit_reason for catch-all admin rule (S80 discipline)', () => {
    const result = applyRedactionToRow(
      {
        id: 2,
        actionType: 'admin.scheduler-cron.trigger-now.ok',
        payloadJson: { cronName: 'cleanup-tokens', durationMs: 5 },
        auditReason: 'Admin (founder@example.com) triggered cron',
      },
      adminCatchAll
    );
    // No payload PII keys → payload passes through unchanged
    expect(result.newPayloadJson).toEqual({ cronName: 'cleanup-tokens', durationMs: 5 });
    // audit_reason gets replaced
    expect(result.newAuditReason).toBe(REDACTED_AUDIT_REASON_MARKER);
    // anyMutation reflects audit_reason replacement
    expect(result.anyMutation).toBe(true);
  });

  it('passes through unchanged for cron.* rows (no PII anywhere)', () => {
    const result = applyRedactionToRow(
      {
        id: 3,
        actionType: 'cron.cleanup_tokens.completed',
        payloadJson: { jobId: 'cleanup:tick:123', durationMs: 100 },
        auditReason: 'Cron tick completed at 2026-05-22T...',
      },
      cronRule
    );
    expect(result.anyMutation).toBe(false);
    expect(result.newPayloadJson).toEqual({ jobId: 'cleanup:tick:123', durationMs: 100 });
    expect(result.newAuditReason).toBe('Cron tick completed at 2026-05-22T...');
  });

  it('handles a row with NULL audit_reason', () => {
    const result = applyRedactionToRow(
      {
        id: 4,
        actionType: 'auth.signin_success',
        payloadJson: { provider: 'google', strategy: 'jwt' },
        auditReason: null,
      },
      AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'auth.signin_success')!
    );
    expect(result.anyMutation).toBe(false);
    expect(result.newPayloadJson).toEqual({ provider: 'google', strategy: 'jwt' });
    expect(result.newAuditReason).toBeNull();
  });

  it('returns anyMutation=true even when ONLY audit_reason gets replaced', () => {
    const result = applyRedactionToRow(
      {
        id: 5,
        actionType: 'admin.blog-archive.refresh.ok',
        payloadJson: { durationMs: 1000, lockAcquired: true },
        auditReason: 'Admin (founder@example.com) retriggered ...',
      },
      adminCatchAll
    );
    expect(result.newPayloadJson).toEqual({ durationMs: 1000, lockAcquired: true });
    expect(result.newAuditReason).toBe(REDACTED_AUDIT_REASON_MARKER);
    expect(result.anyMutation).toBe(true);
  });

  it('full-payload sentinel (admin.pii_access) collapses payload', () => {
    const piiAccessRule = AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'admin.pii_access')!;
    const result = applyRedactionToRow(
      {
        id: 6,
        actionType: 'admin.pii_access',
        payloadJson: { anything: 'goes', here: 1, deeply: { nested: true } },
        auditReason: 'Admin (founder@example.com) accessed PII',
      },
      piiAccessRule
    );
    expect(result.anyMutation).toBe(true);
    expect(result.newPayloadJson).toEqual({ redacted: true, originalKeys: 3 });
    expect(result.newAuditReason).toBe(REDACTED_AUDIT_REASON_MARKER);
  });
});

describe('applyRedactionToRow — defense-in-depth assertions', () => {
  const userImpersonationRule = AUDIT_LOG_REDACTION_RULES.find(
    (r) => r.prefix === 'admin.user_impersonation'
  )!;

  it('never leaks the original PII back into the redacted output', () => {
    const result = applyRedactionToRow(
      {
        id: 100,
        actionType: 'admin.user_impersonation',
        payloadJson: { email: 'leak@example.com', name: 'PII Name' },
        auditReason: 'Admin (founder-leak@example.com) ...',
      },
      userImpersonationRule
    );
    const serialized = JSON.stringify({
      payload: result.newPayloadJson,
      reason: result.newAuditReason,
    });
    expect(serialized).not.toContain('leak@example.com');
    expect(serialized).not.toContain('PII Name');
    expect(serialized).not.toContain('founder-leak@example.com');
  });
});
