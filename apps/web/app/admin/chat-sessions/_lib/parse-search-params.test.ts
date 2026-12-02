/**
 * S84 Wave 1 — direct unit tests for parseSearchParams at /admin/chat-sessions.
 * Pure parser; no mocks needed.
 */

import { describe, it, expect } from 'vitest';

import { parseSearchParams } from './parse-search-params';

describe('parseSearchParams (chat-sessions)', () => {
  it('returns defaults when search params are empty (trailing_30d preset)', () => {
    const result = parseSearchParams({});
    expect(result.period.preset).toBe('trailing_30d');
    expect(result.status).toBeUndefined();
    expect(result.clientId).toBeUndefined();
    expect(result.nameLike).toBeUndefined();
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(100);
  });

  it('accepts the 5 valid period presets', () => {
    expect(parseSearchParams({ period: 'current_month' }).period.preset).toBe('current_month');
    expect(parseSearchParams({ period: 'trailing_90d' }).period.preset).toBe('trailing_90d');
    expect(parseSearchParams({ period: 'trailing_year' }).period.preset).toBe('trailing_year');
    expect(
      parseSearchParams({ period: 'custom', from: '2026-01-01', to: '2026-02-01' }).period.preset
    ).toBe('custom');
    expect(parseSearchParams({ period: 'invalid' }).period.preset).toBe('trailing_30d');
  });

  it('accepts valid status enum values', () => {
    expect(parseSearchParams({ status: 'active' }).status).toBe('active');
    expect(parseSearchParams({ status: 'archived' }).status).toBe('archived');
    expect(parseSearchParams({ status: 'deleted' }).status).toBeUndefined();
  });

  it('parses numeric clientId; rejects non-numeric', () => {
    expect(parseSearchParams({ clientId: '42' }).clientId).toBe(42);
    expect(parseSearchParams({ clientId: 'abc' }).clientId).toBeUndefined();
    expect(parseSearchParams({ clientId: '' }).clientId).toBeUndefined();
  });

  it('trims + truncates nameLike to 100 chars; rejects empty/whitespace', () => {
    expect(parseSearchParams({ nameLike: '  brand audit  ' }).nameLike).toBe('brand audit');
    expect(parseSearchParams({ nameLike: '' }).nameLike).toBeUndefined();
    expect(parseSearchParams({ nameLike: '   ' }).nameLike).toBeUndefined();
    const long = 'x'.repeat(200);
    expect(parseSearchParams({ nameLike: long }).nameLike?.length).toBe(100);
  });

  it('clamps pageSize to CHAT_SESSIONS_PAGE_SIZE_MAX (500)', () => {
    expect(parseSearchParams({ pageSize: '1000' }).pageSize).toBe(500);
    expect(parseSearchParams({ pageSize: '0' }).pageSize).toBe(1);
    expect(parseSearchParams({ pageSize: '50' }).pageSize).toBe(50);
    expect(parseSearchParams({ pageSize: 'abc' }).pageSize).toBe(100);
  });

  it('parses page as numeric ≥1', () => {
    expect(parseSearchParams({ page: '3' }).page).toBe(3);
    expect(parseSearchParams({ page: '0' }).page).toBe(1);
    expect(parseSearchParams({ page: 'abc' }).page).toBe(1);
  });
});
