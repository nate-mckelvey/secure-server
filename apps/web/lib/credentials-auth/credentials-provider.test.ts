/**
 * apps/web/lib/credentials-auth/credentials-provider.test.ts
 *
 * S255 Path PE-2 — DORMANCY pins for the Credentials provider + the flag
 * module. The dormant default (CREDENTIALS_LOGIN_ENABLED unset ⇒ the
 * provider is NOT REGISTERED) is the security boundary that keeps prod
 * byte-identical to the Google-only era until the maintainer flips the flag.
 */

import { describe, it, expect } from 'vitest';

import { buildCredentialsProviderList } from './credentials-provider';
import { CREDENTIALS_LOGIN_ENABLED_ENV, isCredentialsLoginEnabled } from './credentials-login-flag';

describe('isCredentialsLoginEnabled', () => {
  it('is DORMANT for unset / empty / junk values', () => {
    expect(isCredentialsLoginEnabled({})).toBe(false);
    expect(isCredentialsLoginEnabled({ [CREDENTIALS_LOGIN_ENABLED_ENV]: '' })).toBe(false);
    expect(isCredentialsLoginEnabled({ [CREDENTIALS_LOGIN_ENABLED_ENV]: '0' })).toBe(false);
    expect(isCredentialsLoginEnabled({ [CREDENTIALS_LOGIN_ENABLED_ENV]: 'false' })).toBe(false);
    expect(isCredentialsLoginEnabled({ [CREDENTIALS_LOGIN_ENABLED_ENV]: 'maybe' })).toBe(false);
  });

  it('enables only on the explicit allowlist (case-insensitive)', () => {
    for (const v of ['1', 'true', 'TRUE', 'yes', 'on', ' On ']) {
      expect(isCredentialsLoginEnabled({ [CREDENTIALS_LOGIN_ENABLED_ENV]: v })).toBe(true);
    }
  });

  it('env var name is the locked scope-v2 spelling', () => {
    expect(CREDENTIALS_LOGIN_ENABLED_ENV).toBe('CREDENTIALS_LOGIN_ENABLED');
  });
});

describe('buildCredentialsProviderList — dormancy contract', () => {
  it('flag unset ⇒ provider NOT registered (empty list)', () => {
    expect(buildCredentialsProviderList({})).toEqual([]);
  });

  it('flag junk ⇒ still empty', () => {
    expect(buildCredentialsProviderList({ [CREDENTIALS_LOGIN_ENABLED_ENV]: 'nope' })).toEqual([]);
  });

  it('flag on ⇒ exactly one Credentials provider with id "credentials"', () => {
    const list = buildCredentialsProviderList({ [CREDENTIALS_LOGIN_ENABLED_ENV]: '1' });
    expect(list).toHaveLength(1);
    const provider = list[0] as { id?: string; type?: string };
    expect(provider.id).toBe('credentials');
    expect(provider.type).toBe('credentials');
  });
});
