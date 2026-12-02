/**
 * S84 — direct unit tests for parseSearchParams at /admin/users.
 * Pure parser; no mocks needed.
 */

import { describe, it, expect } from 'vitest';

import { parseSearchParams } from './parse-search-params';

describe('parseSearchParams (users)', () => {
  it('returns defaults when search params are empty (trailing_30d preset)', () => {
    const result = parseSearchParams({});
    expect(result.period.preset).toBe('trailing_30d');
    expect(result.role).toBeUndefined();
    expect(result.emailLike).toBeUndefined();
    expect(result.showDeleted).toBeUndefined();
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(100);
  });

  it('accepts the 5 valid period presets', () => {
    expect(parseSearchParams({ period: 'current_month' }).period.preset).toBe('current_month');
    expect(parseSearchParams({ period: 'trailing_90d' }).period.preset).toBe('trailing_90d');
    expect(parseSearchParams({ period: 'trailing_year' }).period.preset).toBe('trailing_year');
    expect(parseSearchParams({ period: 'invalid' }).period.preset).toBe('trailing_30d');
  });

  it('accepts valid role enum values', () => {
    expect(parseSearchParams({ role: 'founder' }).role).toBe('founder');
    expect(parseSearchParams({ role: 'operator' }).role).toBe('operator');
    expect(parseSearchParams({ role: 'pm' }).role).toBeUndefined();
    expect(parseSearchParams({ role: 'client_user' }).role).toBe('client_user');
    expect(parseSearchParams({ role: 'builder' }).role).toBe('builder');
    expect(parseSearchParams({ role: 'superuser' }).role).toBeUndefined();
    expect(parseSearchParams({ role: '' }).role).toBeUndefined();
  });

  it('trims + truncates emailLike to 100 chars; rejects empty/whitespace', () => {
    expect(parseSearchParams({ emailLike: '  alex@example.com  ' }).emailLike).toBe(
      'alex@example.com'
    );
    expect(parseSearchParams({ emailLike: '' }).emailLike).toBeUndefined();
    expect(parseSearchParams({ emailLike: '   ' }).emailLike).toBeUndefined();
    const long = 'x'.repeat(200);
    expect(parseSearchParams({ emailLike: long }).emailLike?.length).toBe(100);
  });

  it("parses showDeleted as '1' / 'true' → true, anything else → undefined", () => {
    expect(parseSearchParams({ showDeleted: '1' }).showDeleted).toBe(true);
    expect(parseSearchParams({ showDeleted: 'true' }).showDeleted).toBe(true);
    expect(parseSearchParams({ showDeleted: '0' }).showDeleted).toBeUndefined();
    expect(parseSearchParams({ showDeleted: 'false' }).showDeleted).toBeUndefined();
    expect(parseSearchParams({}).showDeleted).toBeUndefined();
  });

  it('clamps pageSize to USERS_PAGE_SIZE_MAX (500)', () => {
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
