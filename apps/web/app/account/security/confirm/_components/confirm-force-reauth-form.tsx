/**
 * apps/web/app/account/security/confirm/_components/confirm-force-reauth-form.tsx
 *
 * S97 — client component rendering the GET-confirm form for the public
 * /account/security/confirm page. POSTs to `confirmSelfServiceForce-
 * ReauthAction` on user click, defeating email-client-prefetch
 * auto-redeem (Gmail GoogleProxy / Outlook Safe Links).
 *
 * Uses React 18's `useFormState` + `useFormStatus` (canonical pattern
 * established at S77 jwt-show-once-modal + cloned at S95 confirm-
 * unsubscribe-form).
 */

'use client';

import { useFormState, useFormStatus } from 'react-dom';
import { Button, Card, CardContent, CardHeader, Heading, Stack, Text } from '@client/ui';

import { confirmSelfServiceForceReauthAction } from '../actions';
import type { SerializedConfirmForceReauthResult } from '../../_lib/action-types';
import { formatDate } from '@/lib/format/date';

interface ConfirmForceReauthFormProps {
  token: string;
}

export function ConfirmForceReauthForm({ token }: ConfirmForceReauthFormProps) {
  const [state, formAction] = useFormState<
    SerializedConfirmForceReauthResult | undefined,
    FormData
  >(confirmSelfServiceForceReauthAction, undefined);

  if (state?.ok) {
    return <SuccessBanner state={state} />;
  }

  return (
    <Card>
      <CardHeader>
        <Heading level={2} size={4}>
          Confirm: sign out of other sessions
        </Heading>
        <Text variant="muted">
          When you click Confirm, we&apos;ll sign out all your Client Portal sessions on{' '}
          <strong>other</strong> devices. This device stays signed in.
        </Text>
      </CardHeader>
      <CardContent>
        <form action={formAction}>
          <input type="hidden" name="token" value={token} />
          <Stack gap={4}>
            {state && !state.ok ? (
              <div
                role="alert"
                className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
              >
                {state.message}
              </div>
            ) : null}

            <ConfirmButton />

            <Text variant="caption" className="text-center">
              If you didn&apos;t request this, close this page. Nothing happens unless you click
              Confirm.
            </Text>
          </Stack>
        </form>
      </CardContent>
    </Card>
  );
}

function ConfirmButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" variant="primary" size="lg" className="w-full" disabled={pending}>
      {pending ? 'Signing out other sessions…' : 'Confirm sign-out of other sessions'}
    </Button>
  );
}

function SuccessBanner({ state }: { state: SerializedConfirmForceReauthResult }) {
  if (!state.ok) return null;

  if (state.kind === 'just_redeemed') {
    return (
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            All other sessions ended
          </Heading>
        </CardHeader>
        <CardContent>
          <Stack gap={3}>
            <Text>
              We&apos;ve signed out all your Client Portal sessions on other devices. You&apos;re
              still signed in on this device (we kept your current session). On the other devices,
              you can sign back in normally via Google whenever you want.
            </Text>
            <Text variant="muted">
              If you spot any further unexpected sessions, contact{' '}
              <a href="mailto:support@example.com">support@example.com</a>.
            </Text>
          </Stack>
        </CardContent>
      </Card>
    );
  }

  // already_redeemed — idempotent revisit.
  return (
    <Card>
      <CardHeader>
        <Heading level={2} size={4}>
          Already confirmed
        </Heading>
      </CardHeader>
      <CardContent>
        <Text>
          You confirmed this earlier (on {formatDate(state.previousRedeemedAt)}). Your other
          sessions are already signed out. No further action needed.
        </Text>
      </CardContent>
    </Card>
  );
}
