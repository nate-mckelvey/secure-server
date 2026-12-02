/**
 * apps/web/app/account/security/2fa/push/disable/[subscriptionId]/confirm/_components/confirm-disable-push-form.tsx
 *
 * S105 — Client form for the per-subscription push disable POST-redeem
 * phase. Clones the S103 trusted-device confirm-form shape verbatim with
 * push-specific action wiring.
 */

'use client';

import { useFormState } from 'react-dom';

import { Button, Stack, Text } from '@client/ui';

import { confirmDisablePushSubscriptionAction } from '../../../../actions';
import type { SerializedConfirmDisablePushSubscriptionResult } from '../../../../_lib/action-types';

interface Props {
  token: string;
  subscriptionId: number;
}

export function ConfirmDisablePushForm({ token, subscriptionId }: Props) {
  const [state, formAction] = useFormState<
    SerializedConfirmDisablePushSubscriptionResult | undefined,
    FormData
  >(confirmDisablePushSubscriptionAction, undefined);

  if (state?.ok) {
    const isFullDisable = state.kind === 'push_full_disable_confirmed';
    const isAlready = state.kind === 'push_disable_already_confirmed';
    return (
      <Stack gap={3}>
        <Text>
          {isAlready
            ? 'This confirmation link was already used. The push subscription has been removed.'
            : isFullDisable
              ? 'Push subscription removed. 2FA is now fully disabled on your account. Other sessions have been signed out.'
              : `Push subscription removed.${state.remainingCount !== undefined ? ` ${state.remainingCount} remaining.` : ''}`}
        </Text>
        <a
          href="/account/security"
          className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground self-start"
        >
          Back to account security
        </a>
      </Stack>
    );
  }

  return (
    <form action={formAction}>
      <input type="hidden" name="token" value={token} />
      <input type="hidden" name="subscription_id" value={String(subscriptionId)} />
      <Stack gap={3}>
        {state && !state.ok ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          >
            {state.message}
          </div>
        ) : null}
        <Button type="submit" variant="primary">
          Confirm remove
        </Button>
      </Stack>
    </form>
  );
}
