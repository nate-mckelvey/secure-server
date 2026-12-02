/**
 * apps/web/app/account/security/_lib/auth-secret-rotation-banner-config.ts
 *
 * S128 — feature-flagged config helper for the AUTH_SECRET rotation
 * advance-announce banner. Driven by two env vars set ~24h before a
 * scheduled rotation event per `docs/runbooks/auth-secret-rotation.md`
 * §3 Step 2:
 *
 *   AUTH_SECRET_ROTATION_BANNER_ENABLED=true
 *   AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT=2026-MM-DDTHH:MM:00Z
 *
 * After the rotation lands, §3 Step 4 flips ENABLED=false. Between
 * cutover and that flip the helper auto-returns null (cutover is at-or-
 * past the current moment) so a forgotten Step 4 doesn't leave a stale
 * "rotating tomorrow" banner up.
 *
 * NO-SILENT-DISABLE discipline (mirror of S106 SECONDARY-TYPO-SILENT-
 * DISABLE FOOTGUN): the helper hard-throws when ENABLED=true but
 * CUTOVER_AT is missing or unparseable. A typo at rotation prep must
 * surface immediately, not silently disable the banner. Callers are
 * expected to wrap in try/catch + Sentry-report; the page surface does
 * this so a real user request never crashes on operator config error.
 */

export interface AuthSecretRotationBannerConfig {
  /** Epoch milliseconds for the announced cutover. */
  cutoverAtUtcMs: number;
  /** Original ISO 8601 string from the env var (preserved for display). */
  cutoverAtIso: string;
}

export class AuthSecretRotationBannerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthSecretRotationBannerConfigError';
  }
}

// Minimal env shape — narrower than NodeJS.ProcessEnv (which Next.js
// augments to require NODE_ENV) so test seeds stay short.
type EnvSource = { readonly [key: string]: string | undefined };

/**
 * Returns the banner config when the banner should render, or null
 * when the banner is disabled (env unset, ENABLED!=='true', or the
 * cutover moment has already arrived).
 *
 * Throws `AuthSecretRotationBannerConfigError` when ENABLED='true' but
 * CUTOVER_AT is missing or unparseable.
 */
export function loadAuthSecretRotationBannerConfig(
  env: EnvSource = process.env,
  now: () => number = Date.now
): AuthSecretRotationBannerConfig | null {
  const rawEnabled = env.AUTH_SECRET_ROTATION_BANNER_ENABLED;
  if (rawEnabled !== 'true') {
    return null;
  }

  const rawCutover = env.AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT;
  if (rawCutover === undefined || rawCutover.trim() === '') {
    throw new AuthSecretRotationBannerConfigError(
      'AUTH_SECRET_ROTATION_BANNER_ENABLED=true but ' +
        'AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT is unset. Set both env vars ' +
        'together (NO-SILENT-DISABLE).'
    );
  }

  const cutoverMs = Date.parse(rawCutover);
  if (Number.isNaN(cutoverMs)) {
    throw new AuthSecretRotationBannerConfigError(
      `AUTH_SECRET_ROTATION_BANNER_CUTOVER_AT=${JSON.stringify(rawCutover)} ` +
        'is not a valid ISO 8601 timestamp (expected e.g. 2026-MM-DDTHH:MM:00Z).'
    );
  }

  if (cutoverMs <= now()) {
    // Cutover has arrived or already happened. The rotation is in progress
    // (or operator has not yet flipped ENABLED=false per §3 Step 4) — either
    // way the "rotating at HH:MM UTC" message is no longer the right thing
    // to show users.
    return null;
  }

  return { cutoverAtUtcMs: cutoverMs, cutoverAtIso: rawCutover };
}
