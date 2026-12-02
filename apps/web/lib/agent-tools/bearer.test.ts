/**
 * apps/web/lib/agent-tools/bearer.test.ts
 *
 * S42 / Path AB (PR #2) — unit tests for the bearer-token verifier.
 */

import { describe, it, expect } from 'vitest';

import { verifyBearer } from './bearer';

const SECRET = 'test-secret-' + 'x'.repeat(96);

describe('verifyBearer', () => {
  it('accepts a well-formed Bearer header with matching token', () => {
    const result = verifyBearer(`Bearer ${SECRET}`, { getSecret: () => SECRET });
    expect(result.ok).toBe(true);
  });

  it('accepts case-insensitive Bearer prefix (lowercase "bearer")', () => {
    const result = verifyBearer(`bearer ${SECRET}`, { getSecret: () => SECRET });
    expect(result.ok).toBe(true);
  });

  it('accepts case-insensitive Bearer prefix (mixed case)', () => {
    const result = verifyBearer(`BeArEr ${SECRET}`, { getSecret: () => SECRET });
    expect(result.ok).toBe(true);
  });

  it('tolerates surrounding whitespace', () => {
    const result = verifyBearer(`  Bearer   ${SECRET}  `, { getSecret: () => SECRET });
    expect(result.ok).toBe(true);
  });

  it('rejects when secret env var is unset', () => {
    const result = verifyBearer(`Bearer ${SECRET}`, { getSecret: () => undefined });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('no_secret_configured');
  });

  it('rejects when secret env var is empty string', () => {
    const result = verifyBearer(`Bearer ${SECRET}`, { getSecret: () => '' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('no_secret_configured');
  });

  it('rejects when Authorization header is missing', () => {
    const result = verifyBearer(null, { getSecret: () => SECRET });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('no_authorization');
  });

  it('rejects when Authorization header is undefined', () => {
    const result = verifyBearer(undefined, { getSecret: () => SECRET });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('no_authorization');
  });

  it('rejects when Authorization header is empty string', () => {
    const result = verifyBearer('', { getSecret: () => SECRET });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('no_authorization');
  });

  it('rejects when scheme is not Bearer (Basic auth)', () => {
    const result = verifyBearer('Basic dXNlcjpwYXNz', { getSecret: () => SECRET });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('malformed_authorization');
  });

  it('rejects when token is missing after Bearer prefix', () => {
    const result = verifyBearer('Bearer', { getSecret: () => SECRET });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('malformed_authorization');
  });

  it('rejects when token is just whitespace after Bearer prefix', () => {
    const result = verifyBearer('Bearer    ', { getSecret: () => SECRET });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('malformed_authorization');
  });

  it('rejects when token is wrong (mismatch)', () => {
    const result = verifyBearer(`Bearer wrong-${SECRET}`, { getSecret: () => SECRET });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('token_mismatch');
  });

  it('rejects when token is a prefix of the secret (partial match attack)', () => {
    const result = verifyBearer(`Bearer ${SECRET.slice(0, 20)}`, { getSecret: () => SECRET });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('token_mismatch');
  });

  it('rejects when token has extra suffix appended', () => {
    const result = verifyBearer(`Bearer ${SECRET}extra`, { getSecret: () => SECRET });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('token_mismatch');
  });
});
