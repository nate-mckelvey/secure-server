/**
 * Unit coverage for the audit-log redaction rules registry.
 *
 * Pinned at S144 Path BU. Covers:
 *   - Rule lookup: longest-prefix-wins + exact-match + null on miss
 *   - redactPayloadJson: per-key + sentinel + idempotency + non-object passthrough
 *   - redactAuditReason: keep vs replace
 *   - Registry shape invariants: no empty prefix; uniqueness; sentinel usage
 */

import { describe, expect, it } from 'vitest';

import {
  AUDIT_LOG_REDACTION_RULES,
  REDACTED_AUDIT_REASON_MARKER,
  REDACT_PAYLOAD_SENTINEL,
  buildRedactedKeyMarker,
  findRedactionRule,
  redactAuditReason,
  redactPayloadJson,
} from './audit-log-redaction-rules';

describe('AUDIT_LOG_REDACTION_RULES — registry shape', () => {
  it('every entry has a non-empty prefix string', () => {
    for (const rule of AUDIT_LOG_REDACTION_RULES) {
      expect(typeof rule.prefix).toBe('string');
      expect(rule.prefix.length).toBeGreaterThan(0);
    }
  });

  it('every entry has a non-empty rationale (forces PR-review documentation)', () => {
    for (const rule of AUDIT_LOG_REDACTION_RULES) {
      expect(rule.rationale.length).toBeGreaterThan(10);
    }
  });

  it('no prefix is registered twice', () => {
    const prefixes = AUDIT_LOG_REDACTION_RULES.map((r) => r.prefix);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it('admin.pii_access uses the full-payload sentinel', () => {
    const rule = AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'admin.pii_access');
    expect(rule).toBeDefined();
    expect(rule!.piiKeysInPayload).toContain(REDACT_PAYLOAD_SENTINEL);
  });

  it('catch-all admin prefix replaces audit_reason (founder.email convention)', () => {
    const rule = AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'admin');
    expect(rule).toBeDefined();
    expect(rule!.replaceAuditReason).toBe(true);
  });

  it('cron catch-all does NOT replace audit_reason (no PII in cron narratives)', () => {
    const rule = AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'cron');
    expect(rule).toBeDefined();
    expect(rule!.replaceAuditReason).toBe(false);
  });

  it('orchestrator catch-all does NOT replace audit_reason', () => {
    const rule = AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'orchestrator');
    expect(rule).toBeDefined();
    expect(rule!.replaceAuditReason).toBe(false);
  });
});

describe('findRedactionRule — longest-prefix-wins resolution', () => {
  it('finds the exact admin.pii_access rule over the admin catch-all', () => {
    const rule = findRedactionRule('admin.pii_access');
    expect(rule?.prefix).toBe('admin.pii_access');
  });

  it('finds admin.user_impersonation over the admin catch-all', () => {
    const rule = findRedactionRule('admin.user_impersonation');
    expect(rule?.prefix).toBe('admin.user_impersonation');
  });

  it('finds admin.client_data_export over the admin catch-all', () => {
    const rule = findRedactionRule('admin.client_data_export');
    expect(rule?.prefix).toBe('admin.client_data_export');
  });

  it('falls back to admin catch-all for admin.scheduler-cron.trigger-now.ok', () => {
    const rule = findRedactionRule('admin.scheduler-cron.trigger-now.ok');
    expect(rule?.prefix).toBe('admin');
  });

  it('falls back to admin catch-all for admin.blog-archive.refresh.ok', () => {
    const rule = findRedactionRule('admin.blog-archive.refresh.ok');
    expect(rule?.prefix).toBe('admin');
  });

  it('falls back to admin.seed (specific) over admin catch-all', () => {
    const rule = findRedactionRule('admin.seed');
    expect(rule?.prefix).toBe('admin.seed');
  });

  it('finds auth.signin_success specific rule over auth catch-all', () => {
    const rule = findRedactionRule('auth.signin_success');
    expect(rule?.prefix).toBe('auth.signin_success');
  });

  it('finds auth.signout specific rule', () => {
    const rule = findRedactionRule('auth.signout');
    expect(rule?.prefix).toBe('auth.signout');
  });

  it('falls back to auth catch-all for unknown auth.* event', () => {
    const rule = findRedactionRule('auth.signin_attempt_failed');
    expect(rule?.prefix).toBe('auth');
  });

  it('finds cron rule for cron.legacy_blog_archive_refresh.dormant', () => {
    const rule = findRedactionRule('cron.legacy_blog_archive_refresh.dormant');
    expect(rule?.prefix).toBe('cron');
  });

  it('finds orchestrator rule for orchestrator.cleanup_tokens.completed', () => {
    const rule = findRedactionRule('orchestrator.cleanup_tokens.completed');
    expect(rule?.prefix).toBe('orchestrator');
  });

  it('returns null when no rule matches (rule_missing warning trigger)', () => {
    expect(findRedactionRule('totally.new.prefix')).toBeNull();
    expect(findRedactionRule('something_else')).toBeNull();
  });

  it('does NOT cross dot boundaries — admin_other does NOT match admin', () => {
    expect(findRedactionRule('admin_other')).toBeNull();
  });
});

describe('redactPayloadJson — per-key redaction', () => {
  const userImpersonationRule = AUDIT_LOG_REDACTION_RULES.find(
    (r) => r.prefix === 'admin.user_impersonation'
  )!;
  const piiAccessRule = AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'admin.pii_access')!;
  const adminCatchAll = AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'admin')!;
  const cronRule = AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'cron')!;

  it('replaces listed PII keys with markers', () => {
    const result = redactPayloadJson(
      { email: 'a@b.com', name: 'Alice', otherField: 42 },
      userImpersonationRule
    );
    expect(result.anyKeysRedacted).toBe(true);
    expect(result.redacted).toEqual({
      email: buildRedactedKeyMarker('email'),
      name: buildRedactedKeyMarker('name'),
      otherField: 42,
    });
  });

  it('preserves non-PII keys verbatim', () => {
    const result = redactPayloadJson(
      { email: 'a@b.com', count: 5, nested: { deep: 'value' } },
      userImpersonationRule
    );
    expect(result.redacted).toMatchObject({ count: 5, nested: { deep: 'value' } });
  });

  it('reports anyKeysRedacted=false when none of the listed keys are present', () => {
    const result = redactPayloadJson({ unrelatedField: 'value' }, userImpersonationRule);
    expect(result.anyKeysRedacted).toBe(false);
    expect(result.redacted).toEqual({ unrelatedField: 'value' });
  });

  it('skips null/undefined values without redacting (cannot leak; ignore)', () => {
    const result = redactPayloadJson({ email: null, name: undefined }, userImpersonationRule);
    expect(result.anyKeysRedacted).toBe(false);
    expect(result.redacted).toEqual({ email: null, name: undefined });
  });

  it('is idempotent — re-running on already-redacted output does NOT mutate', () => {
    const once = redactPayloadJson({ email: 'a@b.com', name: 'Alice' }, userImpersonationRule);
    const twice = redactPayloadJson(once.redacted, userImpersonationRule);
    expect(twice.redacted).toEqual(once.redacted);
    // The marker strings are not "PII values" themselves, but the keys
    // exist + are not null → the function will re-mark them. That's still
    // idempotent in the output sense (output is stable across re-runs).
    expect(twice.redacted).toEqual({
      email: buildRedactedKeyMarker('email'),
      name: buildRedactedKeyMarker('name'),
    });
  });

  it('full-payload sentinel collapses to {redacted:true, originalKeys:N}', () => {
    const result = redactPayloadJson(
      { anything: 'goes', here: { nested: 'too' }, more: 'fields' },
      piiAccessRule
    );
    expect(result.anyKeysRedacted).toBe(true);
    expect(result.redacted).toEqual({ redacted: true, originalKeys: 3 });
  });

  it('full-payload sentinel on empty object reports originalKeys:0', () => {
    const result = redactPayloadJson({}, piiAccessRule);
    expect(result.redacted).toEqual({ redacted: true, originalKeys: 0 });
  });

  it('passes through unchanged when rule has empty piiKeys (no PII expected)', () => {
    const payload = { rowCount: 5, gitSha: 'abc' };
    const result = redactPayloadJson(payload, adminCatchAll);
    expect(result.anyKeysRedacted).toBe(false);
    expect(result.redacted).toBe(payload);
  });

  it('passes through unchanged for null payload', () => {
    const result = redactPayloadJson(null, userImpersonationRule);
    expect(result.anyKeysRedacted).toBe(false);
    expect(result.redacted).toBeNull();
  });

  it('passes through unchanged for non-object payload (string / array / number)', () => {
    expect(redactPayloadJson('hello', userImpersonationRule).redacted).toBe('hello');
    expect(redactPayloadJson([1, 2], userImpersonationRule).redacted).toEqual([1, 2]);
    expect(redactPayloadJson(42, userImpersonationRule).redacted).toBe(42);
  });

  it('cron rule passes payload through unchanged (empty piiKeys)', () => {
    const payload = { triggerTimestampMs: 1779, durationMs: 5 };
    const result = redactPayloadJson(payload, cronRule);
    expect(result.anyKeysRedacted).toBe(false);
    expect(result.redacted).toBe(payload);
  });

  it('does NOT mutate the input payload (returns a fresh object)', () => {
    const input = { email: 'a@b.com', name: 'Alice' };
    redactPayloadJson(input, userImpersonationRule);
    expect(input).toEqual({ email: 'a@b.com', name: 'Alice' });
  });
});

describe('redactAuditReason — keep vs replace', () => {
  const adminRule = AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'admin')!;
  const cronRule = AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'cron')!;

  it('replaces audit_reason with the canonical marker when rule.replaceAuditReason=true', () => {
    const result = redactAuditReason('Admin (alex@example.com) closed client 42', adminRule);
    expect(result.replaced).toBe(true);
    expect(result.redacted).toBe(REDACTED_AUDIT_REASON_MARKER);
  });

  it('keeps audit_reason when rule.replaceAuditReason=false', () => {
    const reason = 'Cron tick completed at 2026-05-22T... (articles=116)';
    const result = redactAuditReason(reason, cronRule);
    expect(result.replaced).toBe(false);
    expect(result.redacted).toBe(reason);
  });

  it('passes null through unchanged regardless of rule', () => {
    expect(redactAuditReason(null, adminRule)).toEqual({ redacted: null, replaced: false });
    expect(redactAuditReason(null, cronRule)).toEqual({ redacted: null, replaced: false });
  });

  it('is idempotent — re-replacing already-redacted reason is a no-op', () => {
    const once = redactAuditReason('Admin (alex@example.com) ...', adminRule);
    const twice = redactAuditReason(once.redacted, adminRule);
    expect(twice.redacted).toBe(REDACTED_AUDIT_REASON_MARKER);
  });
});

describe('REDACTED markers — never leak the original value', () => {
  const adminRule = AUDIT_LOG_REDACTION_RULES.find((r) => r.prefix === 'admin')!;
  const userImpersonationRule = AUDIT_LOG_REDACTION_RULES.find(
    (r) => r.prefix === 'admin.user_impersonation'
  )!;

  it('marker does NOT contain the original email string', () => {
    const payload = { email: 'sensitive@example.com', name: 'Real Name' };
    const result = redactPayloadJson(payload, userImpersonationRule);
    const serialized = JSON.stringify(result.redacted);
    expect(serialized).not.toContain('sensitive@example.com');
    expect(serialized).not.toContain('Real Name');
  });

  it('audit_reason marker does NOT contain the original founder email', () => {
    const result = redactAuditReason('Admin (founder@example.com) ...', adminRule);
    expect(result.redacted).not.toContain('founder@example.com');
  });
});

describe('S184 Path DD — client_deployment action_types are covered by existing catch-alls', () => {
  // The write-side deployment actions add admin.client_deployment.* (founder
  // preview/publish/rollback/link_minted) + customer.client_deployment.* (the
  // OAuth connect callback). Like S152/S153, these are covered by the existing
  // 'admin' + 'customer' catch-all prefixes — no new rule needed. This locks
  // that coverage so a future registry edit can't silently drop it.
  const adminDeploymentTypes = [
    'admin.client_deployment.link_minted',
    'admin.client_deployment.previewed',
    'admin.client_deployment.published',
    'admin.client_deployment.publish_failed',
    'admin.client_deployment.rolled_back',
  ];
  const customerDeploymentTypes = [
    'customer.client_deployment.connected',
    'customer.client_deployment.connect_failed',
  ];

  it('every admin.client_deployment.* resolves to the admin catch-all (reason redacted)', () => {
    for (const t of adminDeploymentTypes) {
      const rule = findRedactionRule(t);
      expect(rule?.prefix).toBe('admin');
      expect(rule?.replaceAuditReason).toBe(true);
    }
  });

  it('every customer.client_deployment.* resolves to the customer catch-all', () => {
    for (const t of customerDeploymentTypes) {
      const rule = findRedactionRule(t);
      expect(rule?.prefix).toBe('customer');
    }
  });
});
