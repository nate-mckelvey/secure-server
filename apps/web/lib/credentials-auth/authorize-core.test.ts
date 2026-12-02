/**
 * apps/web/lib/credentials-auth/authorize-core.test.ts
 *
 * S255 Path PE-2 — full decision matrix for the Credentials authorize
 * core with fake deps. LOAD-BEARING pins:
 *   - every failure path returns null (enumeration-safe uniform deny)
 *   - lowercase email normalization feeds the account lookup
 *   - lockout: no real verify while locked; 5th mismatch trips lockout
 *     event + audit row
 *   - every deny path spends one bcrypt-cost verify (timing equalizer)
 *   - rate-limit 'limited' denies BEFORE the account lookup
 *   - S88: no password / hash / email string ever enters an event or
 *     audit payload
 *   - the core never throws (unexpected dep error ⇒ null)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  authorizeCredentialsCore,
  __TIMING_EQUALIZER_HASH_FOR_TESTS,
  type AuthorizeCredentialsDeps,
  type CredentialsLoginAccount,
} from './authorize-core';

const NOW = new Date('2026-06-12T17:00:00.000Z');
const PASSWORD = 'hunter2-the-secret';
const BCRYPT_HASH = '$2y$10$' + 'a'.repeat(53); // opaque fixture

function makeAccount(overrides: Partial<CredentialsLoginAccount> = {}): CredentialsLoginAccount {
  return {
    userId: 42,
    email: 'legacy@example.com',
    name: 'Legacy User',
    image: null,
    role: 'client_user',
    userDeletedAt: null,
    credentialId: 7,
    passwordHash: BCRYPT_HASH,
    hashScheme: 'bcrypt',
    failedAttemptCount: 0,
    lockedUntil: null,
    ...overrides,
  };
}

function makeDeps(overrides: Partial<AuthorizeCredentialsDeps> = {}): AuthorizeCredentialsDeps {
  return {
    findAccount: vi.fn(async () => ({ ok: true as const, account: makeAccount() })),
    verifyPassword: vi.fn(async () => ({ ok: true as const, scheme: 'bcrypt' as const })),
    persistFailure: vi.fn(async () => ({ ok: true as const })),
    resetFailures: vi.fn(async () => ({ ok: true as const })),
    checkRateLimit: vi.fn(async () => ({
      ok: true as const,
      kind: 'allowed' as const,
      count: 1,
      remaining: 29,
    })),
    recordSecurityEvent: vi.fn(async () => undefined),
    writeAudit: vi.fn(async () => undefined),
    now: () => NOW,
    ...overrides,
  };
}

const INPUT = { email: 'legacy@example.com', password: PASSWORD, xForwardedFor: '203.0.113.9' };

beforeEach(() => {
  vi.clearAllMocks();
});

describe('authorizeCredentialsCore — input handling', () => {
  it('normalizes the submitted email to lowercase before the lookup', async () => {
    const deps = makeDeps();
    await authorizeCredentialsCore({ ...INPUT, email: '  Legacy@Example.COM ' }, deps);
    expect(deps.findAccount).toHaveBeenCalledWith('legacy@example.com');
  });

  it.each([
    ['missing email', { email: undefined, password: PASSWORD }],
    ['non-string email', { email: 42, password: PASSWORD }],
    ['at-less email', { email: 'not-an-email', password: PASSWORD }],
    ['missing password', { email: 'a@b.com', password: undefined }],
    ['empty password', { email: 'a@b.com', password: '' }],
    ['non-string password', { email: 'a@b.com', password: { evil: true } }],
  ])('malformed submission (%s) denies without any dep call', async (_label, partial) => {
    const deps = makeDeps();
    const result = await authorizeCredentialsCore({ ...partial, xForwardedFor: null }, deps);
    expect(result).toBeNull();
    expect(deps.findAccount).not.toHaveBeenCalled();
    expect(deps.verifyPassword).not.toHaveBeenCalled();
  });
});

describe('authorizeCredentialsCore — rate limit (outer ring)', () => {
  it('denies on limited BEFORE the account lookup', async () => {
    const deps = makeDeps({
      checkRateLimit: vi.fn(async () => ({
        ok: false as const,
        kind: 'limited' as const,
        count: 31,
        retryAfterSeconds: 1800,
      })),
    });
    const result = await authorizeCredentialsCore(INPUT, deps);
    expect(result).toBeNull();
    expect(deps.findAccount).not.toHaveBeenCalled();
    expect(deps.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'auth.credentials_signin_rate_limited' })
    );
  });

  it('under budget without Redis (in-memory count) proceeds to the lookup', async () => {
    const deps = makeDeps({
      checkRateLimit: vi.fn(async () => ({
        ok: true as const,
        kind: 'redis_unconfigured' as const,
      })),
    });
    await authorizeCredentialsCore(INPUT, deps);
    expect(deps.findAccount).toHaveBeenCalled();
  });
});

describe('authorizeCredentialsCore — account states', () => {
  it('unknown account: uniform null + timing-equalizer verify still runs', async () => {
    const deps = makeDeps({
      findAccount: vi.fn(async () => ({ ok: true as const, account: null })),
    });
    const result = await authorizeCredentialsCore(INPUT, deps);
    expect(result).toBeNull();
    expect(deps.verifyPassword).toHaveBeenCalledTimes(1); // dummy hash, result discarded
    expect(deps.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.credentials_signin_failure',
        payload: { reason: 'unknown_account' },
      })
    );
  });

  it('deleted user: uniform null', async () => {
    const deps = makeDeps({
      findAccount: vi.fn(async () => ({
        ok: true as const,
        account: makeAccount({ userDeletedAt: new Date('2026-01-01') }),
      })),
    });
    expect(await authorizeCredentialsCore(INPUT, deps)).toBeNull();
    expect(deps.resetFailures).not.toHaveBeenCalled();
  });

  it('db lookup failure fails CLOSED (deny + medium event)', async () => {
    const deps = makeDeps({
      findAccount: vi.fn(async () => ({
        ok: false as const,
        kind: 'lookup_failed' as const,
        error: new Error('db down'),
      })),
    });
    expect(await authorizeCredentialsCore(INPUT, deps)).toBeNull();
    expect(deps.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.credentials_signin_lookup_failed',
        severity: 'medium',
      })
    );
  });

  it('locked credential: uniform null, real hash NEVER verified', async () => {
    const deps = makeDeps({
      findAccount: vi.fn(async () => ({
        ok: true as const,
        account: makeAccount({
          failedAttemptCount: 5,
          lockedUntil: new Date(NOW.getTime() + 60_000),
        }),
      })),
    });
    const result = await authorizeCredentialsCore(INPUT, deps);
    expect(result).toBeNull();
    // Only the timing-equalizer call — never against the stored hash.
    const verifyMock = deps.verifyPassword as ReturnType<typeof vi.fn>;
    expect(verifyMock).toHaveBeenCalledTimes(1);
    expect(verifyMock.mock.calls[0]?.[0]?.storedHash).not.toBe(BCRYPT_HASH);
    expect(deps.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'auth.credentials_signin_locked' })
    );
  });

  it('EXPIRED lockout allows a real verify (time-based unlock, no admin dependency)', async () => {
    const deps = makeDeps({
      findAccount: vi.fn(async () => ({
        ok: true as const,
        account: makeAccount({
          failedAttemptCount: 5,
          lockedUntil: new Date(NOW.getTime() - 1),
        }),
      })),
    });
    const result = await authorizeCredentialsCore(INPUT, deps);
    expect(result).not.toBeNull();
  });
});

describe('authorizeCredentialsCore — verify outcomes', () => {
  it('bcrypt success: returns the Google-shape user and resets failures', async () => {
    const deps = makeDeps();
    const result = await authorizeCredentialsCore(INPUT, deps);
    expect(result).toEqual({
      id: '42',
      email: 'legacy@example.com',
      name: 'Legacy User',
      image: null,
    });
    expect(deps.resetFailures).toHaveBeenCalledWith({ credentialId: 7, now: NOW });
    expect(deps.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'auth.credentials_signin_success' })
    );
  });

  it('mismatch below the threshold: persists the incremented counter, null', async () => {
    const deps = makeDeps({
      verifyPassword: vi.fn(async () => ({
        ok: false as const,
        kind: 'mismatch' as const,
        scheme: 'bcrypt' as const,
      })),
    });
    const result = await authorizeCredentialsCore(INPUT, deps);
    expect(result).toBeNull();
    expect(deps.persistFailure).toHaveBeenCalledWith({
      credentialId: 7,
      failedAttemptCount: 1,
      lockedUntil: null,
      now: NOW,
    });
    expect(deps.writeAudit).not.toHaveBeenCalled();
  });

  it('5th consecutive mismatch trips the lockout: persisted horizon + event + audit', async () => {
    const deps = makeDeps({
      findAccount: vi.fn(async () => ({
        ok: true as const,
        account: makeAccount({ failedAttemptCount: 4 }),
      })),
      verifyPassword: vi.fn(async () => ({
        ok: false as const,
        kind: 'mismatch' as const,
        scheme: 'bcrypt' as const,
      })),
    });
    const result = await authorizeCredentialsCore(INPUT, deps);
    expect(result).toBeNull();
    expect(deps.persistFailure).toHaveBeenCalledWith({
      credentialId: 7,
      failedAttemptCount: 5,
      lockedUntil: new Date(NOW.getTime() + 15 * 60 * 1000),
      now: NOW,
    });
    expect(deps.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'auth.credentials_lockout', severity: 'medium' })
    );
    expect(deps.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'auth.credentials_lockout', actorUserId: 42 })
    );
  });

  it('bcrypt mismatch does NOT add an extra equalizer verify (real compare already spent the cost)', async () => {
    const deps = makeDeps({
      verifyPassword: vi.fn(async () => ({
        ok: false as const,
        kind: 'mismatch' as const,
        scheme: 'bcrypt' as const,
      })),
    });
    const result = await authorizeCredentialsCore(INPUT, deps);
    expect(result).toBeNull();
    expect(deps.verifyPassword).toHaveBeenCalledTimes(1);
  });

  it('unsupported stored format: uniform null + operator-signal event, no counter bump', async () => {
    const deps = makeDeps({
      verifyPassword: vi.fn(async () => ({
        ok: false as const,
        kind: 'unsupported_format' as const,
      })),
    });
    const result = await authorizeCredentialsCore(INPUT, deps);
    expect(result).toBeNull();
    expect(deps.persistFailure).not.toHaveBeenCalled();
    // The stored-hash check returns instantly for a junk format, so the
    // bcrypt equalizer runs to keep it indistinguishable from a mismatch.
    const verifyMock = deps.verifyPassword as ReturnType<typeof vi.fn>;
    expect(verifyMock).toHaveBeenCalledTimes(2);
    expect(verifyMock.mock.calls[1]?.[0]?.storedHash).toBe(__TIMING_EQUALIZER_HASH_FOR_TESTS);
    expect(deps.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.credentials_signin_unsupported_format',
        severity: 'medium',
      })
    );
  });
});

describe('authorizeCredentialsCore — S88 payload hygiene + never-throws', () => {
  it('no password / stored-hash / email string in ANY event or audit payload (all paths)', async () => {
    const scenarios: Array<Partial<AuthorizeCredentialsDeps>> = [
      {}, // success
      {
        verifyPassword: vi.fn(async () => ({
          ok: false as const,
          kind: 'mismatch' as const,
          scheme: 'bcrypt' as const,
        })),
      },
      {
        findAccount: vi.fn(async () => ({
          ok: true as const,
          account: makeAccount({ failedAttemptCount: 4 }),
        })),
        verifyPassword: vi.fn(async () => ({
          ok: false as const,
          kind: 'mismatch' as const,
          scheme: 'bcrypt' as const,
        })),
      },
      { findAccount: vi.fn(async () => ({ ok: true as const, account: null })) },
    ];
    for (const overrides of scenarios) {
      const deps = makeDeps(overrides);
      await authorizeCredentialsCore(INPUT, deps);
      const recorded = [
        ...(deps.recordSecurityEvent as ReturnType<typeof vi.fn>).mock.calls,
        ...(deps.writeAudit as ReturnType<typeof vi.fn>).mock.calls,
      ];
      for (const [entry] of recorded) {
        const json = JSON.stringify(entry);
        expect(json).not.toContain(PASSWORD);
        expect(json).not.toContain(BCRYPT_HASH);
        expect(json).not.toContain('legacy@example.com');
      }
    }
  });

  it('never throws: an unexpected dep explosion resolves to null', async () => {
    const deps = makeDeps({
      findAccount: vi.fn(async () => {
        throw new Error('totally unexpected');
      }),
    });
    await expect(authorizeCredentialsCore(INPUT, deps)).resolves.toBeNull();
    expect(deps.recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'auth.credentials_signin_unexpected_error' })
    );
  });

  it('even the security-event writer throwing cannot escape the core', async () => {
    const deps = makeDeps({
      findAccount: vi.fn(async () => {
        throw new Error('boom');
      }),
      recordSecurityEvent: vi.fn(async () => {
        throw new Error('events table down');
      }),
    });
    await expect(authorizeCredentialsCore(INPUT, deps)).resolves.toBeNull();
  });
});
