/**
 * apps/web/lib/totp-encryption-key.ts
 *
 * S98 — singleton wrapper around @client/shared/encryption
 * `loadTotpEncryptionKeyFromEnv`. Caches the decoded Buffer once per
 * process to avoid re-decoding base64 on every 2FA verify.
 *
 * Throws TwoFactorMisconfiguredError when the env var is unset or
 * malformed — the 2FA Server Actions catch this at the perimeter and
 * surface a clear user-facing error + Sentry FATAL breadcrumb.
 *
 * Test-only reset hook for vitest cases that mutate process.env between
 * cases.
 */

import 'server-only';

import {
  InvalidEncryptionKeyError,
  loadTotpEncryptionKeyFromEnv,
  loadTotpEncryptionKeySecondaryFromEnv,
} from '@client/shared';

import { TwoFactorMisconfiguredError } from '@/app/account/security/2fa/_lib/action-types';

let _cachedKey: Buffer | null = null;
// Tri-state cache: `undefined` = not loaded yet; `null` = loaded, env unset
// (steady state); `Buffer` = loaded, secondary key present (rotation window).
let _cachedSecondaryKey: Buffer | null | undefined = undefined;

export function getTotpEncryptionKeyOrThrow(): Buffer {
  if (_cachedKey) return _cachedKey;
  try {
    _cachedKey = loadTotpEncryptionKeyFromEnv();
    return _cachedKey;
  } catch (err) {
    if (err instanceof InvalidEncryptionKeyError) {
      throw new TwoFactorMisconfiguredError(err.message);
    }
    throw err;
  }
}

/**
 * Returns the TOTP_ENCRYPTION_KEY_SECONDARY decoded Buffer when set, or
 * `null` in the steady state. Throws TwoFactorMisconfiguredError when the
 * env var is set-but-malformed (rotation-time typo must hard-fail rather
 * than silently disable the fallback).
 *
 * Used by sign-in verify + disable-confirm decrypt sites via
 * `decryptWithFallback` to support the dual-key rotation transition
 * documented in `docs/runbooks/totp-encryption-key-rotation.md`.
 */
export function getTotpEncryptionKeySecondaryOrNull(): Buffer | null {
  if (_cachedSecondaryKey !== undefined) return _cachedSecondaryKey;
  try {
    _cachedSecondaryKey = loadTotpEncryptionKeySecondaryFromEnv();
    return _cachedSecondaryKey;
  } catch (err) {
    if (err instanceof InvalidEncryptionKeyError) {
      throw new TwoFactorMisconfiguredError(`TOTP_ENCRYPTION_KEY_SECONDARY: ${err.message}`);
    }
    throw err;
  }
}

export function __resetTotpEncryptionKeyCacheForTests(): void {
  _cachedKey = null;
  _cachedSecondaryKey = undefined;
}
