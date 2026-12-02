/**
 * apps/web/app/admin/approvals/_lib/decision-input.test.ts
 *
 * R3 — pure-helper tests for the approval-decision input coercion and the
 * CHECK-violation classifier.
 */

import { describe, expect, it } from 'vitest';

import { coerceDecisionInput, isCheckViolation } from './decision-input';

describe('coerceDecisionInput', () => {
  it('accepts a valid id + reason (trimmed)', () => {
    expect(coerceDecisionInput('12', '  looks good  ')).toEqual({
      pendingActionId: 12,
      reason: 'looks good',
    });
  });

  it('rejects non-positive / non-integer ids', () => {
    for (const bad of ['0', '-3', '1.5', 'abc', null, undefined]) {
      const result = coerceDecisionInput(bad, 'reason');
      expect('error' in result && result.error).toBe('Invalid pending action id.');
    }
  });

  it('requires a non-empty reason — the decided-without-reason rule starts at the form', () => {
    for (const bad of ['', '   ', null, undefined, 42]) {
      const result = coerceDecisionInput('1', bad);
      expect('error' in result && result.error).toBe('A decision reason is required.');
    }
  });

  it('bounds the reason at 2000 chars', () => {
    const result = coerceDecisionInput('1', 'x'.repeat(2001));
    expect('error' in result && result.error).toMatch(/too long/);
  });
});

describe('isCheckViolation', () => {
  it('recognizes MySQL errno 3819', () => {
    expect(isCheckViolation({ errno: 3819 })).toBe(true);
  });

  it('rejects other errors', () => {
    expect(isCheckViolation({ errno: 1062 })).toBe(false);
    expect(isCheckViolation(new Error('nope'))).toBe(false);
    expect(isCheckViolation(null)).toBe(false);
    expect(isCheckViolation(undefined)).toBe(false);
  });
});
