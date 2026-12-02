import { describe, it, expect } from 'vitest';

import { RAW_INTERNAL_ERROR, makeActionErrorMapper } from './action-errors';
import { typedConfirmMatches } from './typed-confirm';

class RateLimitedError extends Error {
  constructor() {
    super('Too many attempts. Try again in 5 minutes.');
    this.name = 'RateLimitedError';
  }
}
class NotFoundError extends Error {
  constructor() {
    super('That item does not exist.');
    this.name = 'NotFoundError';
  }
}
class SpecificRateLimitedError extends RateLimitedError {}

const FALLBACK = { name: 'RequestUnknownError', message: 'Could not do that. Please try again.' };

describe('makeActionErrorMapper', () => {
  const toError = makeActionErrorMapper([RateLimitedError, NotFoundError], FALLBACK);

  it('passes an allowlisted error through by name and message', () => {
    expect(toError(new NotFoundError())).toEqual({
      ok: false,
      name: 'NotFoundError',
      message: 'That item does not exist.',
    });
  });

  it('matches subclasses of an allowlisted class', () => {
    expect(toError(new SpecificRateLimitedError())).toMatchObject({ name: 'RateLimitedError' });
  });

  it('LOAD-BEARING: anything else collapses to the fallback — no driver message leaks', () => {
    const leaky = new Error("ER_ACCESS_DENIED_ERROR: Access denied for user 'client'@'10.0.0.5'");
    for (const err of [leaky, 'a string', null, undefined, { message: 'object' }]) {
      expect(toError(err)).toEqual({ ok: false, ...FALLBACK });
    }
  });

  it('an error that merely copies an allowlisted name is not trusted', () => {
    const impostor = new Error('secret detail');
    impostor.name = 'NotFoundError';
    expect(toError(impostor)).toEqual({ ok: false, ...FALLBACK });
  });

  it('RAW_INTERNAL_ERROR (admin surfaces) shows the raw message of an unexpected error', () => {
    const adminToError = makeActionErrorMapper([NotFoundError], RAW_INTERNAL_ERROR);
    expect(adminToError(new Error('queue offline'))).toEqual({
      ok: false,
      name: 'InternalError',
      message: 'queue offline',
    });
    expect(adminToError(42)).toEqual({
      ok: false,
      name: 'InternalError',
      message: 'unknown error',
    });
  });
});

describe('typedConfirmMatches', () => {
  it('matches exactly after trimming both sides', () => {
    expect(typedConfirmMatches('  ops@client.test ', 'ops@client.test')).toBe(true);
    expect(typedConfirmMatches('Ops@client.test', 'ops@client.test')).toBe(false);
  });

  it('ignores case only when asked', () => {
    expect(typedConfirmMatches('GDPR-ERASURE', 'gdpr-erasure', { caseInsensitive: true })).toBe(
      true
    );
    expect(typedConfirmMatches('GDPR-ERASURE', 'gdpr-erasure')).toBe(false);
  });

  it('never matches an empty or non-string entry, even against an empty name', () => {
    for (const typed of ['', '   ', null, undefined, 42, new File([], 'x')]) {
      expect(typedConfirmMatches(typed, '')).toBe(false);
      expect(typedConfirmMatches(typed, 'queue')).toBe(false);
    }
  });

  it('a partial or padded-inside entry does not match', () => {
    expect(typedConfirmMatches('gdpr', 'gdpr-erasure')).toBe(false);
    expect(typedConfirmMatches('gdpr - erasure', 'gdpr-erasure')).toBe(false);
  });
});
