/**
 * S83 Wave 3 — direct unit tests for the S82-extracted parseSearchParams
 * at /admin/agent-invocations. Closes the test-coverage gap codified at
 * S82 close (parsers extracted but never directly tested).
 *
 * The parser is pure (no DB calls) — these tests run without mocks.
 */

import { describe, it, expect } from 'vitest';

import { parseSearchParams } from './parse-search-params';

describe('parseSearchParams (agent-invocations)', () => {
  it('returns defaults when search params are empty (trailing_30d preset)', () => {
    const result = parseSearchParams({});
    expect(result.period.preset).toBe('trailing_30d');
    expect(result.agentId).toBeUndefined();
    expect(result.model).toBeUndefined();
    expect(result.parentType).toBeUndefined();
    expect(result.parentId).toBeUndefined();
    expect(result.errorOnly).toBeUndefined();
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(100);
  });

  it('accepts the 5 valid period presets', () => {
    expect(parseSearchParams({ period: 'current_month' }).period.preset).toBe('current_month');
    expect(parseSearchParams({ period: 'trailing_90d' }).period.preset).toBe('trailing_90d');
    expect(parseSearchParams({ period: 'trailing_year' }).period.preset).toBe('trailing_year');
  });

  it('trims agentId; treats empty / whitespace-only as undefined', () => {
    expect(parseSearchParams({ agentId: 'compliance-guardian' }).agentId).toBe(
      'compliance-guardian'
    );
    expect(parseSearchParams({ agentId: '  ' }).agentId).toBeUndefined();
    expect(parseSearchParams({ agentId: '' }).agentId).toBeUndefined();
  });

  it('accepts valid parentType enum values', () => {
    expect(parseSearchParams({ parentType: 'chat_session' }).parentType).toBe('chat_session');
    expect(parseSearchParams({ parentType: 'user' }).parentType).toBe('user');
    expect(parseSearchParams({ parentType: 'invalid' }).parentType).toBeUndefined();
  });

  it('parentId requires parentType to be set', () => {
    // parentId without parentType → undefined (defense-in-depth)
    expect(parseSearchParams({ parentId: '7' }).parentId).toBeUndefined();
    expect(parseSearchParams({ parentType: 'chat_session', parentId: '7' }).parentId).toBe(7);
    expect(
      parseSearchParams({ parentType: 'chat_session', parentId: 'abc' }).parentId
    ).toBeUndefined();
  });

  it("parses errorOnly tri-value ('1' / 'true' → true; else undefined)", () => {
    expect(parseSearchParams({ errorOnly: '1' }).errorOnly).toBe(true);
    expect(parseSearchParams({ errorOnly: 'true' }).errorOnly).toBe(true);
    expect(parseSearchParams({ errorOnly: 'false' }).errorOnly).toBeUndefined();
    expect(parseSearchParams({ errorOnly: '0' }).errorOnly).toBeUndefined();
  });

  it('clamps pageSize to INVOCATIONS_PAGE_SIZE_MAX = 500', () => {
    expect(parseSearchParams({ pageSize: '50' }).pageSize).toBe(50);
    expect(parseSearchParams({ pageSize: '9999' }).pageSize).toBe(500);
    expect(parseSearchParams({ pageSize: '0' }).pageSize).toBe(1);
  });
});
