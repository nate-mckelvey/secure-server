/**
 * apps/web/app/account/security/_components/push-subscriptions-list.tsx
 *
 * S105 — Client component for the "Push notifications" card on
 * /account/security. Renders the list of active push subscription rows + a
 * per-row remove form (POSTs to requestDisablePushSubscriptionAction).
 *
 * The remove flow uses the canonical S95 GET-confirm + POST-redeem email
 * pattern: clicking Remove mints a confirm token + sends an email; the
 * actual soft-delete happens on the confirm page.
 */

'use client';

import { useState } from 'react';
import Script from 'next/script';

import { Button, Stack, Text } from '@client/ui';

import { requestDisablePushSubscriptionAction } from '../2fa/push/actions';
import type { SerializedRequestDisablePushSubscriptionResult } from '../2fa/push/_lib/action-types';

export interface PushSubscriptionListRow {
  id: number;
  deviceName: string | null;
  userAgent: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  /** S107 — non-null when the user successfully tapped the matching number
   *  on the test-push round-trip at enrollment time. Pre-S107 rows are
   *  grandfathered via migration 0033 backfill. */
  confirmedAt: string | null;
}

interface Props {
  subscriptions: PushSubscriptionListRow[];
  turnstileSiteKey: string;
}

export function PushSubscriptionsList({ subscriptions, turnstileSiteKey }: Props) {
  return (
    <Stack gap={4}>
      <Script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer />
      {subscriptions.length === 0 ? (
        <Text>You have no push subscriptions enrolled.</Text>
      ) : (
        <Stack gap={3}>
          {subscriptions.map((sub) => (
            <PushSubscriptionRow
              key={sub.id}
              subscription={sub}
              turnstileSiteKey={turnstileSiteKey}
            />
          ))}
        </Stack>
      )}
    </Stack>
  );
}

function PushSubscriptionRow({
  subscription,
  turnstileSiteKey,
}: {
  subscription: PushSubscriptionListRow;
  turnstileSiteKey: string;
}) {
  const [result, setResult] = useState<SerializedRequestDisablePushSubscriptionResult | null>(null);

  async function onSubmit(formData: FormData) {
    formData.set('subscription_id', String(subscription.id));
    const r = await requestDisablePushSubscriptionAction(undefined, formData);
    setResult(r);
  }

  const displayName = subscription.deviceName ?? 'Unnamed device';
  const isConfirmed = subscription.confirmedAt !== null;

  return (
    <div className="rounded-md border border-input bg-card p-4">
      <Stack gap={2}>
        <Stack direction="row" gap={2} justify="between" align="center">
          <Stack gap={1}>
            <Stack direction="row" gap={2} align="center">
              <Text>
                <strong>{displayName}</strong>
              </Text>
              {isConfirmed ? (
                <span
                  className="rounded-full bg-green-100 px-2 py-0.5 text-xs text-green-800"
                  title="The test notification was tapped successfully on this device."
                >
                  ✓ Confirmed
                </span>
              ) : (
                <span
                  className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-800"
                  title="This device hasn't completed the test notification. Sign-in challenges may still work, but if they fail you'll need to use TOTP / a security key / a trusted device instead."
                >
                  ⚠ Untested
                </span>
              )}
            </Stack>
            <Text variant="caption">
              Enrolled {formatIso(subscription.createdAt)}
              {subscription.lastUsedAt
                ? ` · Last used ${formatIso(subscription.lastUsedAt)}`
                : ' · Never used'}
            </Text>
          </Stack>
          <form action={onSubmit}>
            <div
              className="cf-turnstile"
              data-sitekey={turnstileSiteKey}
              data-action={`push_disable_request`}
            />
            <Button type="submit" variant="secondary" size="sm">
              Remove
            </Button>
          </form>
        </Stack>
        {result && !result.ok ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          >
            {result.message}
          </div>
        ) : null}
        {result && result.ok ? (
          <Text variant="caption">
            We&apos;ve emailed you a confirmation link. Click it within 1 hour to complete the
            removal.
          </Text>
        ) : null}
      </Stack>
    </div>
  );
}

function formatIso(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}
