/**
 * apps/web/app/admin/queues/_lib/parse-search-params.test.ts
 *
 * S92 direct unit coverage for the /admin/queues dead letters parser.
 * Mirrors the 10-of-10 parseSearchParams.test.ts coverage convention
 * across admin observability surfaces.
 */

import { describe, it, expect } from 'vitest';

import { parseSearchParams } from './parse-search-params';
import {
  CASCADE_KINDS,
  DLQ_PAGE_SIZE_DEFAULT,
  DLQ_PAGE_SIZE_MAX,
} from '@/lib/admin/load-orchestrator-dlq';

describe('parseSearchParams — /admin/queues dead letters', () => {
  it('returns defaults when no params provided (trailing_30d + all + page 1 + default pageSize)', () => {
    const f = parseSearchParams({});
    expect(f.period.preset).toBe('trailing_30d');
    expect(f.cascadeKind).toBe('all');
    expect(f.idempotencyKeySearch).toBeUndefined();
    expect(f.page).toBe(1);
    expect(f.pageSize).toBe(DLQ_PAGE_SIZE_DEFAULT);
  });

  it('accepts each canonical cascadeKind value verbatim', () => {
    for (const kind of ['all', ...CASCADE_KINDS] as const) {
      const f = parseSearchParams({ cascadeKind: kind });
      expect(f.cascadeKind).toBe(kind);
    }
  });

  it('falls back to all when cascadeKind is invalid', () => {
    expect(parseSearchParams({ cascadeKind: 'bogus' }).cascadeKind).toBe('all');
    expect(parseSearchParams({ cascadeKind: 'close_cascade' }).cascadeKind).toBe('all');
    expect(parseSearchParams({ cascadeKind: '' }).cascadeKind).toBe('all');
  });

  it('accepts each period preset verbatim', () => {
    for (const preset of [
      'trailing_30d',
      'current_month',
      'trailing_90d',
      'trailing_year',
    ] as const) {
      const f = parseSearchParams({ period: preset });
      expect(f.period.preset).toBe(preset);
    }
  });

  it('falls back to trailing_30d for invalid preset', () => {
    expect(parseSearchParams({ period: 'bogus' }).period.preset).toBe('trailing_30d');
    expect(parseSearchParams({ period: '' }).period.preset).toBe('trailing_30d');
  });

  it('resolves custom range with from + to', () => {
    const f = parseSearchParams({
      period: 'custom',
      from: '2026-04-01',
      to: '2026-04-30',
    });
    expect(f.period.preset).toBe('custom');
    expect(f.period.periodStart.toISOString()).toContain('2026-04-01');
    expect(f.period.periodEnd.toISOString()).toContain('2026-04-30');
  });

  it('falls back to trailing_30d when custom preset has missing from/to', () => {
    expect(parseSearchParams({ period: 'custom' }).period.preset).toBe('trailing_30d');
    expect(parseSearchParams({ period: 'custom', from: '2026-04-01' }).period.preset).toBe(
      'trailing_30d'
    );
  });

  it('trims + accepts non-empty idempotencyKey substring', () => {
    expect(parseSearchParams({ idempotencyKey: 'close-cascade:42:' }).idempotencyKeySearch).toBe(
      'close-cascade:42:'
    );
    expect(parseSearchParams({ idempotencyKey: '  trim-me  ' }).idempotencyKeySearch).toBe(
      'trim-me'
    );
    expect(parseSearchParams({ idempotencyKey: '   ' }).idempotencyKeySearch).toBeUndefined();
    expect(parseSearchParams({ idempotencyKey: '' }).idempotencyKeySearch).toBeUndefined();
  });

  it('coerces page + pageSize numerically + clamps to bounds', () => {
    expect(parseSearchParams({ page: '5' }).page).toBe(5);
    expect(parseSearchParams({ page: '0' }).page).toBe(1);
    expect(parseSearchParams({ page: 'bogus' }).page).toBe(1);
    expect(parseSearchParams({ pageSize: '250' }).pageSize).toBe(250);
    expect(parseSearchParams({ pageSize: '99999' }).pageSize).toBe(DLQ_PAGE_SIZE_MAX);
    expect(parseSearchParams({ pageSize: '0' }).pageSize).toBe(1);
    expect(parseSearchParams({ pageSize: 'bogus' }).pageSize).toBe(DLQ_PAGE_SIZE_DEFAULT);
  });

  it('uses first value when search param array-shaped', () => {
    const f = parseSearchParams({
      cascadeKind: ['cleanup_tokens', 'gdpr_erasure'],
      page: ['3', '7'],
    });
    expect(f.cascadeKind).toBe('cleanup_tokens');
    expect(f.page).toBe(3);
  });
});
