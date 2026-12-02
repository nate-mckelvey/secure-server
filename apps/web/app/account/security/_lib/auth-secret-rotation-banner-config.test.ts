import { describe, it, expect } from 'vitest';

import {
  AuthSecretRotationBannerConfigError,
  loadAuthSecretRotationBannerConfig,
} from './auth-secret-rotation-banner-config';

const NOW_MS = Date.parse('2026-05-20T20:00:00Z');
const now = () => NOW_MS;

describe('loadAuthSecretRotationBannerConfig', () => {
  it('returns null when both env vars are unset', () => {
    expect(loadAuthSecretRotationBannerConfig({}, now)).toBeNull();
  });

  it('returns null when ENABLED is unset even if CUTOVER_AT is set', () => {
    expect(
      loadAuthSecretRotationBannerConfig(
        { AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT: '2026-05-21T04:00:00Z' },
        now
      )
    ).toBeNull();
  });

  it('returns null when ENABLED is the literal string "false"', () => {
    expect(
      loadAuthSecretRotationBannerConfig(
        {
          AUTH_SECRET_ROTATION_BANNER_ENABLED: 'false',
          AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT: '2026-05-21T04:00:00Z',
        },
        now
      )
    ).toBeNull();
  });

  it('returns null when ENABLED is a non-"true" truthy value (NO-COERCE)', () => {
    // 'TRUE', '1', 'yes' etc. all return null — only literal 'true' enables.
    expect(
      loadAuthSecretRotationBannerConfig(
        {
          AUTH_SECRET_ROTATION_BANNER_ENABLED: 'TRUE',
          AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT: '2026-05-21T04:00:00Z',
        },
        now
      )
    ).toBeNull();
  });

  it('returns config when ENABLED=true and cutover is in the future', () => {
    const result = loadAuthSecretRotationBannerConfig(
      {
        AUTH_SECRET_ROTATION_BANNER_ENABLED: 'true',
        AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT: '2026-05-21T04:00:00Z',
      },
      now
    );
    expect(result).toEqual({
      cutoverAtUtcMs: Date.parse('2026-05-21T04:00:00Z'),
      cutoverAtIso: '2026-05-21T04:00:00Z',
    });
  });

  it('returns null when cutover is exactly the current moment (boundary)', () => {
    expect(
      loadAuthSecretRotationBannerConfig(
        {
          AUTH_SECRET_ROTATION_BANNER_ENABLED: 'true',
          AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT: '2026-05-20T20:00:00Z',
        },
        now
      )
    ).toBeNull();
  });

  it('returns null when cutover is in the past (rotation already happened)', () => {
    expect(
      loadAuthSecretRotationBannerConfig(
        {
          AUTH_SECRET_ROTATION_BANNER_ENABLED: 'true',
          AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT: '2026-05-19T04:00:00Z',
        },
        now
      )
    ).toBeNull();
  });

  it('throws when ENABLED=true but CUTOVER_AT is unset (NO-SILENT-DISABLE)', () => {
    expect(() =>
      loadAuthSecretRotationBannerConfig({ AUTH_SECRET_ROTATION_BANNER_ENABLED: 'true' }, now)
    ).toThrow(AuthSecretRotationBannerConfigError);
  });

  it('throws when ENABLED=true but CUTOVER_AT is empty/whitespace', () => {
    expect(() =>
      loadAuthSecretRotationBannerConfig(
        {
          AUTH_SECRET_ROTATION_BANNER_ENABLED: 'true',
          AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT: '   ',
        },
        now
      )
    ).toThrow(AuthSecretRotationBannerConfigError);
  });

  it('throws when CUTOVER_AT is not a parseable ISO 8601 timestamp', () => {
    expect(() =>
      loadAuthSecretRotationBannerConfig(
        {
          AUTH_SECRET_ROTATION_BANNER_ENABLED: 'true',
          AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT: 'not-a-date',
        },
        now
      )
    ).toThrow(AuthSecretRotationBannerConfigError);
  });

  it('preserves the raw ISO string verbatim in cutoverAtIso', () => {
    const result = loadAuthSecretRotationBannerConfig(
      {
        AUTH_SECRET_ROTATION_BANNER_ENABLED: 'true',
        AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT: '2026-05-21T04:00:00.000Z',
      },
      now
    );
    expect(result?.cutoverAtIso).toBe('2026-05-21T04:00:00.000Z');
    expect(result?.cutoverAtUtcMs).toBe(Date.parse('2026-05-21T04:00:00.000Z'));
  });
});
