/**
 * Unit coverage for load-audit-log-overview pure exports.
 *
 * Pinned at S144 Path BU. DB-touching paths covered in the integration
 * test; this file pins the pure helpers + constants.
 */

import { describe, expect, it } from 'vitest';

import {
  AUDIT_LOG_DISPLAY_TRUNCATE_CHARS,
  AUDIT_LOG_PAGE_SIZE_DEFAULT,
  AUDIT_LOG_PAGE_SIZE_MAX,
  REDACTED_FILTER_VALUES,
  REDACTION_WINDOW_DAYS,
  buildAuditReasonPreview,
  buildPayloadPreview,
  computePastWindowCutoff,
} from './load-audit-log-overview';

describe('constants', () => {
  it('AUDIT_LOG_DISPLAY_TRUNCATE_CHARS = 200 (KEY-MATERIAL-LOGGING-STYLE defense)', () => {
    expect(AUDIT_LOG_DISPLAY_TRUNCATE_CHARS).toBe(200);
  });

  it('AUDIT_LOG_PAGE_SIZE_DEFAULT = 100; MAX = 500', () => {
    expect(AUDIT_LOG_PAGE_SIZE_DEFAULT).toBe(100);
    expect(AUDIT_LOG_PAGE_SIZE_MAX).toBe(500);
  });

  it('REDACTED_FILTER_VALUES enumerates all 3 redacted-state slices', () => {
    expect(REDACTED_FILTER_VALUES).toEqual(['all', 'only_redacted', 'only_unredacted']);
  });

  it('REDACTION_WINDOW_DAYS = 30 (matches cron + schema contract)', () => {
    expect(REDACTION_WINDOW_DAYS).toBe(30);
  });
});

describe('buildPayloadPreview', () => {
  it('JSON-stringifies object payload', () => {
    const result = buildPayloadPreview({ a: 1, b: 'two' });
    expect(result).toBe('{"a":1,"b":"two"}');
  });

  it('passes string payload through as-is', () => {
    expect(buildPayloadPreview('hello')).toBe('hello');
  });

  it('truncates at 200 chars + appends (truncated) marker', () => {
    const big = { value: 'x'.repeat(500) };
    const result = buildPayloadPreview(big);
    expect(result.endsWith('… (truncated)')).toBe(true);
    expect(result.length).toBeLessThan(250);
  });

  it('returns empty string for null/undefined', () => {
    expect(buildPayloadPreview(null)).toBe('');
    expect(buildPayloadPreview(undefined)).toBe('');
  });

  it('returns empty string when JSON.stringify throws', () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;
    expect(buildPayloadPreview(circular)).toBe('');
  });
});

describe('buildAuditReasonPreview', () => {
  it('passes through unchanged when under cap', () => {
    expect(buildAuditReasonPreview('Admin (founder@example.com) closed client 42')).toBe(
      'Admin (founder@example.com) closed client 42'
    );
  });

  it('truncates beyond 200 chars + (truncated) marker', () => {
    const big = 'x'.repeat(500);
    const result = buildAuditReasonPreview(big);
    expect(result.endsWith('… (truncated)')).toBe(true);
  });

  it('null returns empty string', () => {
    expect(buildAuditReasonPreview(null)).toBe('');
  });
});

describe('computePastWindowCutoff', () => {
  it('subtracts 30 days from now', () => {
    const now = new Date('2026-05-22T16:00:00.000Z');
    const cutoff = computePastWindowCutoff(now);
    expect(cutoff.toISOString()).toBe('2026-04-22T16:00:00.000Z');
  });
});
