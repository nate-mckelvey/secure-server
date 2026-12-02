'use client';

import { useFormState, useFormStatus } from 'react-dom';

import { Button, Stack, Text } from '@client/ui';

import { confirmDisableWebauthnCredentialAction } from '../../../../actions';
import type { SerializedConfirmDisableWebauthnCredentialViaEmailResult } from '../../../../_lib/action-types';

export function ConfirmDisableWebauthnCredentialForm({
  token,
  credentialId,
}: {
  token: string;
  credentialId: string;
}) {
  const [state, formAction] = useFormState<
    SerializedConfirmDisableWebauthnCredentialViaEmailResult | undefined,
    FormData
  >(confirmDisableWebauthnCredentialAction, undefined);

  if (state?.ok) {
    return (
      <Stack gap={3}>
        <Text>
          {state.kind === 'webauthn_disable_already_confirmed'
            ? 'This security key was already removed.'
            : state.kind === 'webauthn_full_disable_confirmed'
              ? 'Security key removed. 2FA is now fully disabled on your account.'
              : `Security key removed. You have ${state.remainingCount ?? 0} other security key(s) remaining.`}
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
        <input type="hidden" name="credentialId" value={credentialId} />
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
      {pending ? 'Removing security key…' : 'Remove security key'}
    </Button>
  );
}
