/**
 * apps/web/app/account/security/_components/vapid-rotation-banner.tsx
 *
 * S129 — advance-announce banner for VAPID keypair rotation. Renders for
 * the ~60-day re-enrollment window before a scheduled rotation per
 * `docs/runbooks/vapid-private-key-rotation.md` §3 Step 4; auto-disappears
 * at-or-after the cutover moment (helper returns null past cutover).
 *
 * Pure server component — receives the resolved config from the page
 * (which calls `loadVapidRotationBannerConfig`). When config is null,
 * renders nothing (caller need not branch).
 *
 * NOT dismissible. VAPID rotation INVALIDATES every existing push
 * subscription at cutover (codified VAPID-ROTATION-INVALIDATES-
 * SUBSCRIPTIONS FOOTGUN at S106) — there's no graceful-degrade path
 * the way AUTH_SECRET rotation has. Users MUST re-enable push on each
 * device or they lose their push 2FA factor entirely. A security-
 * critical user-comms surface must persist across the announce window.
 */

import type { VapidRotationBannerConfig } from '../_lib/vapid-rotation-banner-config';

interface VapidRotationBannerProps {
  config: VapidRotationBannerConfig | null;
}

export function VapidRotationBanner({ config }: VapidRotationBannerProps) {
  if (!config) return null;

  const cutoverDisplay = formatCutoverDisplay(config.cutoverAtUtcMs);

  return (
    <aside
      role="status"
      aria-live="polite"
      data-testid="vapid-rotation-banner"
      className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900"
    >
      <p className="font-medium">
        Push notifications will be reset on{' '}
        <time dateTime={config.cutoverAtIso}>{cutoverDisplay}</time>.
      </p>
      <p className="mt-1">
        You&apos;ll need to re-enable push notifications on each device to keep receiving them after
        the rotation. Existing subscriptions stop working at the cutover time. Questions? Email{' '}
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
