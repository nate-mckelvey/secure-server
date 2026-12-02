/**
 * apps/web/lib/account-security-token-loader.test.ts
 *
 * S97 — server-side read-only loader coverage. Asserts:
 *   - Hashes plaintext + forwards to the schema-adjacent helper
 *   - Forwards the supplied `now` for expiry discrimination
 *   - Does NOT call any UPDATE path (email-client-prefetch defense)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as SharedModule from '@client/shared';

const mocks = vi.hoisted(() => ({
  lookupAccountSecurityTokenStatusByHash: vi.fn(),
}));

vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedModule>();
  return { ...actual };
});

vi.mock('@client/db', () => ({
  lookupAccountSecurityTokenStatusByHash: (opts: unknown) =>
    mocks.lookupAccountSecurityTokenStatusByHash(opts),
}));

vi.mock('server-only', () => ({}));

import { loadAccountSecurityTokenStatus } from './account-security-token-loader';
import { hashAccountSecurityToken } from '@client/shared';

const TOKEN_PLAINTEXT = 'plaintext-token-43ch-base64url-test-loaderQ7';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('loadAccountSecurityTokenStatus', () => {
  it('hashes plaintext + forwards to lookup helper', async () => {
    mocks.lookupAccountSecurityTokenStatusByHash.mockResolvedValue({ status: 'not_found' });

    const now = new Date('2026-05-16T12:30:00.000Z');
    await loadAccountSecurityTokenStatus({ plaintext: TOKEN_PLAINTEXT, now });

    expect(mocks.lookupAccountSecurityTokenStatusByHash).toHaveBeenCalledTimes(1);
    const call = mocks.lookupAccountSecurityTokenStatusByHash.mock.calls[0]?.[0] as {
      hash: string;
      now: Date;
    };
    expect(call.hash).toBe(hashAccountSecurityToken(TOKEN_PLAINTEXT));
    expect(call.now).toEqual(now);
  });

  it('returns the discriminated outcome verbatim (valid)', async () => {
    const tokenRow = {
      id: 1,
      tokenHash: 'h',
      userId: 42,
      kind: 'self_service_force_reauth',
      requestSource: 'self_service',
      requestedIp: null,
      issuedAt: new Date(0),
      expiresAt: new Date('2026-05-16T13:00:00.000Z'),
      redeemedAt: null,
      redeemedIp: null,
      createdAt: new Date(0),
    };
    mocks.lookupAccountSecurityTokenStatusByHash.mockResolvedValue({
      status: 'valid',
      token: tokenRow,
    });

    const result = await loadAccountSecurityTokenStatus({
      plaintext: TOKEN_PLAINTEXT,
      now: new Date('2026-05-16T12:30:00.000Z'),
    });

    expect(result.status).toBe('valid');
    if (result.status !== 'valid') return;
    expect(result.token).toEqual(tokenRow);
  });

  it('returns the discriminated outcome verbatim (not_found)', async () => {
    mocks.lookupAccountSecurityTokenStatusByHash.mockResolvedValue({ status: 'not_found' });

    const result = await loadAccountSecurityTokenStatus({
      plaintext: TOKEN_PLAINTEXT,
      now: new Date(),
    });

    expect(result.status).toBe('not_found');
  });
});
