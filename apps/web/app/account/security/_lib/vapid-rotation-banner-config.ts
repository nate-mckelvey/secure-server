/**
 * apps/web/app/account/security/_lib/vapid-rotation-banner-config.ts
 *
 * S129 — feature-flagged config helper for the VAPID keypair rotation
 * advance-announce banner. Mirrors S128's AUTH_SECRET banner shape with
 * VAPID-specific semantics (re-enrollment, not sign-out).
 *
 * Driven by two env vars set ~60 days before a scheduled rotation event
 * per `docs/runbooks/vapid-private-key-rotation.md` §3 Step 4:
 *
 *   VAPID_ROTATION_BANNER_ENABLED=true
 *   VAPID_ROTATION_BANNER_CUTOVER_AT=2026-MM-DDTHH:MM:00Z
 *
 * After the rotation lands + the 60-day re-enrollment window closes, §3
 * Step 8 flips ENABLED=false. Between cutover and that flip the helper
 * auto-returns null (cutover is at-or-past the current moment) so a
 * forgotten Step 8 doesn't leave a stale "rotating tomorrow" banner up.
 *
 * NO-SILENT-DISABLE discipline (mirror of S106 SECONDARY-TYPO-SILENT-
 * DISABLE FOOTGUN; extended at S128 for the AUTH_SECRET banner): the
 * helper hard-throws when ENABLED=true but CUTOVER_AT is missing or
 * unparseable. A typo at rotation prep must surface immediately, not
 * silently disable the banner. Callers are expected to wrap in try/catch
 * + Sentry-report; the page surface does this so a real user request
 * never crashes on operator config error.
 *
 * VAPID-specific semantic: unlike AUTH_SECRET (which graceful-degrades
 * to "you'll be signed out briefly + need to sign in again"), VAPID
 * rotation INVALIDATES every existing push subscription at cutover with
 * no graceful-degrade path (codified VAPID-ROTATION-INVALIDATES-
 * SUBSCRIPTIONS FOOTGUN at S106). The banner copy therefore directs
 * users to RE-ENABLE push on each device, not just acknowledge a brief
 * interruption.
 */

export interface VapidRotationBannerConfig {
  /** Epoch milliseconds for the announced cutover. */
  cutoverAtUtcMs: number;
  /** Original ISO 8601 string from the env var (preserved for display). */
  cutoverAtIso: string;
}

export class VapidRotationBannerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VapidRotationBannerConfigError';
  }
}

// Minimal env shape — narrower than NodeJS.ProcessEnv (which Next.js
// augments to require NODE_ENV) so test seeds stay short. Codified
// TS-TEST-ENV-SHAPE at S128.
type EnvSource = { readonly [key: string]: string | undefined };

/**
 * Returns the banner config when the banner should render, or null
 * when the banner is disabled (env unset, ENABLED!=='true', or the
 * cutover moment has already arrived).
 *
 * Throws `VapidRotationBannerConfigError` when ENABLED='true' but
 * CUTOVER_AT is missing or unparseable.
 */
export function loadVapidRotationBannerConfig(
  env: EnvSource = process.env,
  now: () => number = Date.now
): VapidRotationBannerConfig | null {
  const rawEnabled = env.VAPID_ROTATION_BANNER_ENABLED;
  if (rawEnabled !== 'true') {
    return null;
  }

  const rawCutover = env.VAPID_ROTATION_BANNER_CUTOVER_AT;
  if (rawCutover === undefined || rawCutover.trim() === '') {
    throw new VapidRotationBannerConfigError(
      'VAPID_ROTATION_BANNER_ENABLED=true but ' +
        'VAPID_ROTATION_BANNER_CUTOVER_AT is unset. Set both env vars ' +
        'together (NO-SILENT-DISABLE).'
    );
  }

  const cutoverMs = Date.parse(rawCutover);
  if (Number.isNaN(cutoverMs)) {
    throw new VapidRotationBannerConfigError(
      `VAPID_ROTATION_BANNER_CUTOVER_AT=${JSON.stringify(rawCutover)} ` +
        'is not a valid ISO 8601 timestamp (expected e.g. 2026-MM-DDTHH:MM:00Z).'
    );
  }

  if (cutoverMs <= now()) {
    // Cutover has arrived or already happened. The rotation is in progress
    // (or operator has not yet flipped ENABLED=false per §3 Step 8) — either
    // way the "rotating at HH:MM UTC" message is no longer the right thing
    // to show users.
    return null;
  }

  return { cutoverAtUtcMs: cutoverMs, cutoverAtIso: rawCutover };
}
