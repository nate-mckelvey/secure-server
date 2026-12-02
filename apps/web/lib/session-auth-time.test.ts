/**
 * apps/web/lib/session-auth-time.test.ts
 *
 * LOAD-BEARING: the absolute session lifetime middleware and the node jwt
 * callback both enforce.
 */

import { describe, expect, it } from 'vitest';

import { SESSION_MAX_AGE_SECONDS, isSessionPastMaxAge } from './session-auth-time';

const NOW = 1_800_000_000;

describe('isSessionPastMaxAge', () => {
  it('is false inside the max age, including the exact boundary', () => {
    expect(isSessionPastMaxAge(NOW - 60, NOW)).toBe(false);
    expect(isSessionPastMaxAge(NOW - SESSION_MAX_AGE_SECONDS, NOW)).toBe(false);
  });

  it('is true one second past the max age', () => {
    expect(isSessionPastMaxAge(NOW - SESSION_MAX_AGE_SECONDS - 1, NOW)).toBe(true);
  });

  it.each([undefined, null, '1800000000', NaN])('is true for an undatable authTime %j', (v) => {
    expect(isSessionPastMaxAge(v, NOW)).toBe(true);
  });
});
