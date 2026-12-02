/**
 * apps/web/lib/credentials-password-reset-token-loader.test.ts
 *
 * S256 Path PE-3 — read-only reset-token loader coverage. Asserts:
 *   - Hashes plaintext + forwards to the schema-adjacent lookup helper
 *     (no UPDATE path reachable — email-client-prefetch defense).
 *   - UNIFORM-FAILURE COLLAPSE: every non-valid lookup outcome AND a
 *     valid token of a DIFFERENT kind all map to {status:'invalid'}
 *     (cross-enum REJECT at the GET phase WITHOUT consuming anything).
 *   - 'valid' only for an unredeemed, unexpired credentials_password_reset
 *     token, and no token fields leak through the result.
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

import { loadCredentialsPasswordResetTokenStatus } from './credentials-password-reset-token-loader';
import { hashCredentialsPasswordResetToken } from '@client/shared';

// Low-entropy fixture (gitleaks S132/S255 class — entropy < 3.5).
const TOKEN_PLAINTEXT = 'plaintext-token-test-loader-aaaaaaaaaaaaaaa';
const NOW = new Date('2026-06-12T18:00:00.000Z');

function makeTokenRow(kind: string) {
  return {
    id: 9,
    tokenHash: 'h',
    userId: 42,
    kind,
    requestSource: 'self_service',
    requestedIp: null,
    issuedAt: new Date(0),
    expiresAt: new Date('2026-06-12T19:00:00.000Z'),
    redeemedAt: null,
    redeemedIp: null,
    createdAt: new Date(0),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('loadCredentialsPasswordResetTokenStatus', () => {
  it('hashes plaintext + forwards to the lookup helper with `now`', async () => {
    mocks.lookupAccountSecurityTokenStatusByHash.mockResolvedValue({ status: 'not_found' });

    await loadCredentialsPasswordResetTokenStatus({ plaintext: TOKEN_PLAINTEXT, now: NOW });

    expect(mocks.lookupAccountSecurityTokenStatusByHash).toHaveBeenCalledTimes(1);
    const call = mocks.lookupAccountSecurityTokenStatusByHash.mock.calls[0]?.[0] as {
      hash: string;
      now: Date;
    };
    expect(call.hash).toBe(hashCredentialsPasswordResetToken(TOKEN_PLAINTEXT));
    expect(call.now).toEqual(NOW);
  });

  it("returns 'valid' (and ONLY the boolean — no token fields) for a valid reset-kind token", async () => {
    mocks.lookupAccountSecurityTokenStatusByHash.mockResolvedValue({
      status: 'valid',
      token: makeTokenRow('credentials_password_reset'),
    });

    const result = await loadCredentialsPasswordResetTokenStatus({
      plaintext: TOKEN_PLAINTEXT,
      now: NOW,
    });

    expect(result).toEqual({ status: 'valid' });
  });

  it("collapses a VALID token of a DIFFERENT kind to 'invalid' (cross-enum REJECT, nothing consumed)", async () => {
    mocks.lookupAccountSecurityTokenStatusByHash.mockResolvedValue({
      status: 'valid',
      token: makeTokenRow('self_service_force_reauth'),
    });

    const result = await loadCredentialsPasswordResetTokenStatus({
      plaintext: TOKEN_PLAINTEXT,
      now: NOW,
    });

    expect(result).toEqual({ status: 'invalid' });
  });

  it.each(['not_found', 'expired', 'already_redeemed'] as const)(
    "collapses lookup status %s to the uniform 'invalid'",
    async (status) => {
      mocks.lookupAccountSecurityTokenStatusByHash.mockResolvedValue(
        status === 'not_found'
          ? { status }
          : status === 'expired'
            ? { status, token: makeTokenRow('credentials_password_reset') }
            : {
                status,
                token: makeTokenRow('credentials_password_reset'),
                previousRedeemedAt: new Date('2026-06-12T17:00:00.000Z'),
              }
      );

      const result = await loadCredentialsPasswordResetTokenStatus({
        plaintext: TOKEN_PLAINTEXT,
        now: NOW,
      });

      expect(result).toEqual({ status: 'invalid' });
    }
  );
});
