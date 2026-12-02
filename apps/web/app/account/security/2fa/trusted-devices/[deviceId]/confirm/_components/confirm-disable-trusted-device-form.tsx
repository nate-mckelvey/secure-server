'use client';

import { useFormState, useFormStatus } from 'react-dom';

import { Button, Stack, Text } from '@client/ui';

import { confirmDisableTrustedDeviceAction } from '../actions';
import type { SerializedConfirmDisableTrustedDeviceResult } from '../../../_lib/action-types';

export function ConfirmDisableTrustedDeviceForm({
  token,
  deviceId,
}: {
  token: string;
  deviceId: number;
}) {
  const [state, formAction] = useFormState<
    SerializedConfirmDisableTrustedDeviceResult | undefined,
    FormData
  >(confirmDisableTrustedDeviceAction, undefined);

  if (state?.ok) {
    return (
      <Stack gap={3}>
        <Text>
          {state.kind === 'untrust_already_confirmed'
            ? 'This trusted device was already untrusted.'
            : `Trusted device removed. You have ${state.remainingCount ?? 0} other trusted device(s) remaining.`}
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
      <Stack gap={3}>
        <input type="hidden" name="token" value={token} />
        <input type="hidden" name="device_id" value={String(deviceId)} />
        {state && !state.ok ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          >
            {state.message}
          </div>
        ) : null}
        <SubmitButton />
      </Stack>
    </form>
  );
}

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" variant="primary" size="lg" disabled={pending}>
      {pending ? 'Untrusting…' : 'Untrust this device'}
    </Button>
  );
}
