/**
 * apps/web/lib/credentials-auth/set-password-core.test.ts
 *
 * S299 — unit coverage for the pure set-password core (deps-injected; no
 * bcrypt cost, no DB, no Redis). Asserts: validation (min/max/confirm),
 * hash-at-rest (the upsert receives the HASHED value, never the plaintext),
 * idempotent re-set (created:false), reset-token invalidation is called,
 * fail-closed on malformed input, and persist-failure surfaced WITHOUT
 * throwing.
 */

import { describe, it, expect, vi } from 'vitest';

import { setUserPasswordCore, type SetUserPasswordDeps } from './set-password-core';

const FIXED_NOW = new Date('2026-06-21T12:00:00.000Z');
const VALID_PW = 'team-set-pw-12'; // ≥ 8, low-entropy fixture (gitleaks-safe)

function makeDeps(overrides: Partial<SetUserPasswordDeps> = {}): SetUserPasswordDeps {
  return {
    hashPassword: vi.fn(async (pw: string) => `bcrypt::${pw}`),
    upsertCredential: vi.fn(async () => ({ ok: true, created: true }) as const),
    expireResetTokens: vi.fn(async () => ({ ok: true, expiredCount: 0 }) as const),
    now: () => FIXED_NOW,
    ...overrides,
  };
}

describe('setUserPasswordCore — validation', () => {
  it('rejects a password shorter than the minimum WITHOUT hashing or writing', async () => {
    const deps = makeDeps();
    const out = await setUserPasswordCore(
      { userId: 7, password: 'short', passwordConfirm: 'short' },
      deps
    );
    expect(out).toEqual({
      ok: false,
      kind: 'validation',
      message: expect.stringContaining('at least'),
    });
    expect(deps.hashPassword).not.toHaveBeenCalled();
    expect(deps.upsertCredential).not.toHaveBeenCalled();
  });

  it('rejects an over-length password (> 256)', async () => {
    const deps = makeDeps();
    const out = await setUserPasswordCore(
      { userId: 7, password: 'a'.repeat(257), passwordConfirm: 'a'.repeat(257) },
      deps
    );
    expect(out).toEqual({
      ok: false,
      kind: 'validation',
      message: expect.stringContaining('at most'),
    });
    expect(deps.hashPassword).not.toHaveBeenCalled();
  });

  it('rejects a confirm-field mismatch', async () => {
    const deps = makeDeps();
    const out = await setUserPasswordCore(
      { userId: 7, password: VALID_PW, passwordConfirm: `${VALID_PW}-x` },
      deps
    );
    expect(out).toEqual({ ok: false, kind: 'validation', message: 'Passwords do not match.' });
    expect(deps.upsertCredential).not.toHaveBeenCalled();
  });

  it('fails closed on non-string input (no throw)', async () => {
    const deps = makeDeps();
    const out = await setUserPasswordCore(
      { userId: 7, password: undefined, passwordConfirm: null },
      deps
    );
    expect(out.ok).toBe(false);
    expect(out).toMatchObject({ kind: 'validation' });
    expect(deps.upsertCredential).not.toHaveBeenCalled();
  });
});

describe('setUserPasswordCore — happy path', () => {
  it('hashes then upserts the HASH (never the plaintext) and reports created', async () => {
    const deps = makeDeps();
    const out = await setUserPasswordCore(
      { userId: 42, password: VALID_PW, passwordConfirm: VALID_PW },
      deps
    );
    expect(out).toEqual({ ok: true, created: true, outstandingResetTokensExpired: 0 });

    expect(deps.hashPassword).toHaveBeenCalledWith(VALID_PW);
    // hash-at-rest: the upsert received the hashed value, NOT the plaintext.
    const upsertArg = (deps.upsertCredential as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(upsertArg).toEqual({ userId: 42, passwordHash: `bcrypt::${VALID_PW}`, now: FIXED_NOW });
    expect(upsertArg.passwordHash).not.toBe(VALID_PW);
  });

  it('reports created:false on an idempotent re-set (rotation)', async () => {
    const deps = makeDeps({
      upsertCredential: vi.fn(async () => ({ ok: true, created: false }) as const),
      expireResetTokens: vi.fn(async () => ({ ok: true, expiredCount: 2 }) as const),
    });
    const out = await setUserPasswordCore(
      { userId: 42, password: VALID_PW, passwordConfirm: VALID_PW },
      deps
    );
    expect(out).toEqual({ ok: true, created: false, outstandingResetTokensExpired: 2 });
  });

  it('invalidates outstanding reset tokens after the upsert', async () => {
    const deps = makeDeps({
      expireResetTokens: vi.fn(async () => ({ ok: true, expiredCount: 3 }) as const),
    });
    const out = await setUserPasswordCore(
      { userId: 9, password: VALID_PW, passwordConfirm: VALID_PW },
      deps
    );
    expect(deps.expireResetTokens).toHaveBeenCalledWith({ userId: 9, now: FIXED_NOW });
    expect(out).toMatchObject({ ok: true, outstandingResetTokensExpired: 3 });
  });

  it('still succeeds (tokens=null) when the best-effort invalidation fails', async () => {
    const deps = makeDeps({
      expireResetTokens: vi.fn(
        async () => ({ ok: false, kind: 'persist_failed', error: new Error('x') }) as const
      ),
    });
    const out = await setUserPasswordCore(
      { userId: 9, password: VALID_PW, passwordConfirm: VALID_PW },
      deps
    );
    expect(out).toEqual({ ok: true, created: true, outstandingResetTokensExpired: null });
  });
});

describe('setUserPasswordCore — persistence failure', () => {
  it('surfaces a credential-upsert failure as persist_failed (no token work, no throw)', async () => {
    const deps = makeDeps({
      upsertCredential: vi.fn(
        async () => ({ ok: false, kind: 'persist_failed', error: new Error('db down') }) as const
      ),
    });
    const out = await setUserPasswordCore(
      { userId: 1, password: VALID_PW, passwordConfirm: VALID_PW },
      deps
    );
    expect(out).toEqual({ ok: false, kind: 'persist_failed' });
    expect(deps.expireResetTokens).not.toHaveBeenCalled();
  });

  it('surfaces a hashing throw as persist_failed (never propagates)', async () => {
    const deps = makeDeps({
      hashPassword: vi.fn(async () => {
        throw new Error('kdf exploded');
      }),
    });
    const out = await setUserPasswordCore(
      { userId: 1, password: VALID_PW, passwordConfirm: VALID_PW },
      deps
    );
    expect(out).toEqual({ ok: false, kind: 'persist_failed' });
    expect(deps.upsertCredential).not.toHaveBeenCalled();
  });
});
