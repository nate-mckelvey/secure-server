/**
 * apps/web/app/account/security/_components/auth-secret-rotation-banner.tsx
 *
 * S128 — advance-announce banner for AUTH_SECRET rotation. Renders 24h
 * before a scheduled rotation per `docs/runbooks/auth-secret-rotation.md`
 * §3 Step 2; auto-disappears at-or-after the cutover moment (helper
 * returns null past cutover).
 *
 * Pure server component — receives the resolved config from the page
 * (which calls `loadAuthSecretRotationBannerConfig`). When config is
 * null, renders nothing (caller need not branch).
 *
 * NOT dismissible. The rotation event will sign the user out and reset
 * trusted-device / push-challenge cookies — a security-critical user-
 * comms surface must persist across the announce window.
 */

import type { AuthSecretRotationBannerConfig } from '../_lib/auth-secret-rotation-banner-config';

interface AuthSecretRotationBannerProps {
  config: AuthSecretRotationBannerConfig | null;
}

export function AuthSecretRotationBanner({ config }: AuthSecretRotationBannerProps) {
  if (!config) return null;

  const cutoverDisplay = formatCutoverDisplay(config.cutoverAtUtcMs);

  return (
    <aside
      role="status"
      aria-live="polite"
      data-testid="auth-secret-rotation-banner"
      className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900"
    >
      <p className="font-medium">
        Scheduled session-key rotation at{' '}
        <time dateTime={config.cutoverAtIso}>{cutoverDisplay}</time>.
      </p>
      <p className="mt-1">
        You&apos;ll be signed out briefly and need to sign in again. Trusted-device cookies and push
        challenges will also reset. Questions? Email{' '}
        <a href="mailto:support@example.com" className="underline">
          support@example.com
        </a>
        .
      </p>
    </aside>
  );
}

function formatCutoverDisplay(utcMs: number): string {
  const d = new Date(utcMs);
  return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}
