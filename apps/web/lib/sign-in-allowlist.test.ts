/**
 * apps/web/lib/sign-in-allowlist.test.ts
 *
 * Decision matrix for the invite-only sign-in gate. LOAD-BEARING pins:
 *   - an OAuth identity with no users row is DENIED (no auto-provisioning)
 *   - a soft-deleted user is DENIED
 *   - a lookup error is DENIED (fail closed)
 *   - the email is normalized before the lookup
 *   - credentials sign-ins pass without a second lookup
 */

import { describe, it, expect, vi } from 'vitest';

import { decideSignIn, emailDomainForLog, type SignInAllowlistDeps } from './sign-in-allowlist';

function deps(
  findUserByEmail: SignInAllowlistDeps['findUserByEmail'] = async () => ({
    id: 7,
    deletedAt: null,
  })
): SignInAllowlistDeps {
  return { findUserByEmail: vi.fn(findUserByEmail) };
}

describe('decideSignIn', () => {
  it('allows an OAuth sign-in whose email matches an active user', async () => {
    const d = deps();
    const decision = await decideSignIn({ provider: 'google', email: 'sam@client.test' }, d);
    expect(decision).toEqual({ allowed: true, userId: 7 });
  });

  it('denies an OAuth identity with no users row instead of auto-provisioning it', async () => {
    const decision = await decideSignIn(
      { provider: 'google', email: 'stranger@gmail.test' },
      deps(async () => null)
    );
    expect(decision).toEqual({ allowed: false, reason: 'not_invited' });
  });

  it('denies a soft-deleted user', async () => {
    const decision = await decideSignIn(
      { provider: 'microsoft-entra-id', email: 'gone@client.test' },
      deps(async () => ({ id: 9, deletedAt: new Date('2026-10-01T00:00:00Z') }))
    );
    expect(decision).toEqual({ allowed: false, reason: 'deactivated' });
  });

  it('denies when the lookup throws (fail closed)', async () => {
    const decision = await decideSignIn(
      { provider: 'google', email: 'sam@client.test' },
      deps(async () => {
        throw new Error('db down');
      })
    );
    expect(decision).toEqual({ allowed: false, reason: 'lookup_failed' });
  });

  it('denies a provider profile with no usable email', async () => {
    const d = deps();
    expect(await decideSignIn({ provider: 'google', email: null }, d)).toEqual({
      allowed: false,
      reason: 'no_email',
    });
    expect(await decideSignIn({ provider: 'google', email: 'not-an-email' }, d)).toEqual({
      allowed: false,
      reason: 'no_email',
    });
    expect(d.findUserByEmail).not.toHaveBeenCalled();
  });

  it('normalizes the email before looking it up', async () => {
    const d = deps();
    await decideSignIn({ provider: 'google', email: '  Sam@Client.test ' }, d);
    expect(d.findUserByEmail).toHaveBeenCalledWith('sam@client.test');
  });

  it('passes credentials sign-ins through without a second lookup', async () => {
    const d = deps();
    const decision = await decideSignIn({ provider: 'credentials', email: 'x@client.test' }, d);
    expect(decision).toEqual({ allowed: true, userId: null });
    expect(d.findUserByEmail).not.toHaveBeenCalled();
  });
});

describe('emailDomainForLog', () => {
  it('keeps only the domain', () => {
    expect(emailDomainForLog('Someone@Gmail.test')).toBe('gmail.test');
    expect(emailDomainForLog(undefined)).toBeNull();
  });
});
