/**
 * apps/web/lib/admin/load-production-health.test.ts
 *
 * S140 Path BQ — unit tests for the pure exports of load-production-health.
 * The full per-substrate probing coverage lives at
 * `apps/web/app/admin/production-health/page.integration.test.ts`.
 */

import { describe, expect, it } from 'vitest';

import {
  ERROR_MESSAGE_TRUNCATE_CHARS,
  formatHealthBadge,
  summarizeHealth,
  truncateErrorMessage,
  type SubstrateProbeResult,
  type SubstrateStatus,
} from './load-production-health';

function makeProbe(
  overrides: Partial<SubstrateProbeResult> & {
    slug: SubstrateProbeResult['slug'];
    status: SubstrateStatus;
    critical: boolean;
  }
): SubstrateProbeResult {
  return {
    label: overrides.slug,
    latencyMs: overrides.status === 'ok' ? 5 : null,
    checkedAt: new Date('2026-05-22T14:00:00Z'),
    errorMessage: overrides.status === 'ok' ? '' : 'probe failed',
    details: [],
    ...overrides,
  };
}

describe('formatHealthBadge', () => {
  it('returns ok for ok status', () => {
    expect(formatHealthBadge('ok')).toBe('ok');
  });

  it('returns degraded for degraded status', () => {
    expect(formatHealthBadge('degraded')).toBe('degraded');
  });

  it('returns unreachable for unreachable status', () => {
    expect(formatHealthBadge('unreachable')).toBe('unreachable');
  });
});

describe('truncateErrorMessage', () => {
  it('returns empty string for null', () => {
    expect(truncateErrorMessage(null)).toBe('');
  });

  it('returns empty string for undefined', () => {
    expect(truncateErrorMessage(undefined)).toBe('');
  });

  it('returns the input unchanged when under the cap', () => {
    expect(truncateErrorMessage('boom')).toBe('boom');
  });

  it('returns the input unchanged when exactly at the cap', () => {
    const exact = 'x'.repeat(ERROR_MESSAGE_TRUNCATE_CHARS);
    expect(truncateErrorMessage(exact)).toBe(exact);
  });

  it('truncates strings over the cap and appends a marker', () => {
    const long = 'a'.repeat(ERROR_MESSAGE_TRUNCATE_CHARS + 50);
    const out = truncateErrorMessage(long);
    expect(out.startsWith('a'.repeat(ERROR_MESSAGE_TRUNCATE_CHARS))).toBe(true);
    expect(out.endsWith('… (truncated)')).toBe(true);
    expect(out.length).toBeLessThanOrEqual(ERROR_MESSAGE_TRUNCATE_CHARS + '… (truncated)'.length);
  });

  it('coerces a non-string input via String()', () => {
    // Realistic edge case — some error.message paths surface objects.
    const obj = { toString: () => 'object-message' };
    expect(truncateErrorMessage(obj as unknown as string)).toBe('object-message');
  });
});

describe('summarizeHealth', () => {
  it('returns overall=ok when every substrate is ok', () => {
    const probes: SubstrateProbeResult[] = [
      makeProbe({ slug: 'db', status: 'ok', critical: true }),
      makeProbe({ slug: 'redis', status: 'ok', critical: true }),
    ];
    expect(summarizeHealth(probes)).toEqual({
      overallStatus: 'ok',
      criticalDown: 0,
      warnings: 0,
    });
  });

  it('returns overall=critical when a critical substrate is unreachable', () => {
    const probes: SubstrateProbeResult[] = [
      makeProbe({ slug: 'db', status: 'unreachable', critical: true }),
      makeProbe({ slug: 'redis', status: 'ok', critical: true }),
    ];
    expect(summarizeHealth(probes)).toEqual({
      overallStatus: 'critical',
      criticalDown: 1,
      warnings: 0,
    });
  });

  it('counts multiple critical-unreachables independently', () => {
    const probes: SubstrateProbeResult[] = [
      makeProbe({ slug: 'db', status: 'unreachable', critical: true }),
      makeProbe({ slug: 'redis', status: 'unreachable', critical: true }),
    ];
    expect(summarizeHealth(probes)).toEqual({
      overallStatus: 'critical',
      criticalDown: 2,
      warnings: 0,
    });
  });

  it('returns overall=degraded when a non-critical substrate is unreachable', () => {
    const probes: SubstrateProbeResult[] = [
      makeProbe({ slug: 'db', status: 'ok', critical: true }),
      makeProbe({ slug: 'redis', status: 'unreachable', critical: false }),
    ];
    expect(summarizeHealth(probes)).toEqual({
      overallStatus: 'degraded',
      criticalDown: 0,
      warnings: 1,
    });
  });

  it('returns overall=degraded when a critical substrate is degraded (not unreachable)', () => {
    const probes: SubstrateProbeResult[] = [
      makeProbe({ slug: 'db', status: 'degraded', critical: true }),
      makeProbe({ slug: 'redis', status: 'ok', critical: true }),
    ];
    expect(summarizeHealth(probes)).toEqual({
      overallStatus: 'degraded',
      criticalDown: 0,
      warnings: 0,
    });
  });

  it('returns overall=degraded when a non-critical substrate is degraded', () => {
    const probes: SubstrateProbeResult[] = [
      makeProbe({ slug: 'db', status: 'ok', critical: true }),
      makeProbe({ slug: 'redis', status: 'degraded', critical: false }),
    ];
    expect(summarizeHealth(probes)).toEqual({
      overallStatus: 'degraded',
      criticalDown: 0,
      warnings: 1,
    });
  });

  it('prioritizes critical-down over warnings in overall status', () => {
    const probes: SubstrateProbeResult[] = [
      makeProbe({ slug: 'db', status: 'unreachable', critical: true }),
      makeProbe({ slug: 'redis', status: 'unreachable', critical: false }),
    ];
    expect(summarizeHealth(probes)).toEqual({
      overallStatus: 'critical',
      criticalDown: 1,
      warnings: 1,
    });
  });

  it('returns overall=ok for an empty substrate list', () => {
    expect(summarizeHealth([])).toEqual({
      overallStatus: 'ok',
      criticalDown: 0,
      warnings: 0,
    });
  });
});
