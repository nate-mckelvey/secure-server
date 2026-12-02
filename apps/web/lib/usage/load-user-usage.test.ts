/**
 * apps/web/lib/usage/load-user-usage.test.ts
 *
 * R1 — unit tests for the /usage query helper's pure surface: UTC month
 * windows (incl. year boundaries), rollup math folding of raw SQL aggregate
 * output, honest source labeling, and the money/token formatters. The DB
 * paths are covered by the join-shape eslint gate (require-tenant-scope) +
 * route-level smoke; no live-DB assertions here per repo convention for
 * loader pure cores.
 */

import { describe, expect, it } from 'vitest';

import {
  formatTokens,
  formatUsd,
  monthWindowUtc,
  sumTotals,
  usageSourceLabel,
} from './load-user-usage';

describe('monthWindowUtc', () => {
  it('computes the current UTC month window (half-open)', () => {
    const now = new Date(Date.UTC(2026, 7, 13, 15, 30, 0)); // 2026-08-13
    const w = monthWindowUtc(now, 0);
    expect(w.start.toISOString()).toBe('2026-08-01T00:00:00.000Z');
    expect(w.end.toISOString()).toBe('2026-09-01T00:00:00.000Z');
    expect(w.label).toBe('2026-08');
  });

  it('computes the prior month window', () => {
    const now = new Date(Date.UTC(2026, 7, 13));
    const w = monthWindowUtc(now, -1);
    expect(w.start.toISOString()).toBe('2026-07-01T00:00:00.000Z');
    expect(w.end.toISOString()).toBe('2026-08-01T00:00:00.000Z');
    expect(w.label).toBe('2026-07');
  });

  it('crosses the year boundary going backwards (January → prior December)', () => {
    const now = new Date(Date.UTC(2026, 0, 5));
    const w = monthWindowUtc(now, -1);
    expect(w.start.toISOString()).toBe('2025-12-01T00:00:00.000Z');
    expect(w.end.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(w.label).toBe('2025-12');
  });

  it('crosses the year boundary going forwards (December current month ends in January)', () => {
    const now = new Date(Date.UTC(2025, 11, 31, 23, 59, 59));
    const w = monthWindowUtc(now, 0);
    expect(w.start.toISOString()).toBe('2025-12-01T00:00:00.000Z');
    expect(w.end.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(w.label).toBe('2025-12');
  });

  it('start of month boundary instant belongs to the month (half-open)', () => {
    const now = new Date(Date.UTC(2026, 7, 1, 0, 0, 0, 0));
    const w = monthWindowUtc(now, 0);
    expect(w.start.getTime()).toBe(now.getTime());
    expect(w.label).toBe('2026-08');
  });
});

describe('sumTotals', () => {
  it('folds SQL string decimals and numeric counts', () => {
    const t = sumTotals({
      invocations: 7,
      costUsd: '0.00168859',
      inputTokens: '12733',
      outputTokens: 14,
    });
    expect(t.invocations).toBe(7);
    expect(t.costUsd).toBeCloseTo(0.00168859, 10);
    expect(t.inputTokens).toBe(12733);
    expect(t.outputTokens).toBe(14);
  });

  it('treats null/undefined aggregates as zero (empty result set)', () => {
    const t = sumTotals({
      invocations: null,
      costUsd: null,
      inputTokens: undefined,
      outputTokens: null,
    });
    expect(t).toEqual({ invocations: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 });
  });
});

describe('usageSourceLabel', () => {
  it("labels 'devjock_billing' as Metered", () => {
    expect(usageSourceLabel('devjock_billing')).toBe('Metered');
  });

  it("labels 'char_based' as Estimated", () => {
    expect(usageSourceLabel('char_based')).toBe('Estimated');
  });

  it('labels null / undefined (pre-feature rows) as Estimated (legacy)', () => {
    expect(usageSourceLabel(null)).toBe('Estimated (legacy)');
    expect(usageSourceLabel(undefined)).toBe('Estimated (legacy)');
  });

  it('labels an unknown future source honestly as Estimated (legacy) rather than Metered', () => {
    expect(usageSourceLabel('some_new_source')).toBe('Estimated (legacy)');
  });
});

describe('formatUsd', () => {
  it('renders exact zero as $0.00', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd('0.00000000')).toBe('$0.00');
  });

  it('renders sub-cent ledger costs at full 8-decimal precision (never a dishonest $0.00)', () => {
    expect(formatUsd('0.00168859')).toBe('$0.00168859');
    expect(formatUsd(0.00000001)).toBe('$0.00000001');
  });

  it('renders >= one cent with 2 decimals', () => {
    expect(formatUsd(0.01)).toBe('$0.01');
    expect(formatUsd(1.5)).toBe('$1.50');
    expect(formatUsd('12.34567890')).toBe('$12.35');
  });

  it('is defensive on non-numeric input', () => {
    expect(formatUsd('not-a-number')).toBe('$0.00');
  });
});

describe('formatTokens', () => {
  it('thousands-separates deterministically', () => {
    expect(formatTokens(12733)).toBe('12,733');
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(1234567)).toBe('1,234,567');
  });
});
