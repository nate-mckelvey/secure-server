/**
 * apps/web/app/account/security/2fa/regenerate-codes/confirm/_components/confirm-regenerate-form.tsx
 *
 * S98 — public confirm form for regenerate-recovery-codes flow. On success
 * renders the plaintext-show-once modal (clone of enroll-two-factor-form's
 * RecoveryCodesModal).
 */

'use client';

import { useFormState, useFormStatus } from 'react-dom';
import { Button, Card, CardContent, CardHeader, Heading, Stack, Text } from '@client/ui';

import { RecoveryCodesModal } from '../../../_components/recovery-codes-modal';
import { confirmRegenerateRecoveryCodesAction } from '../actions';
import type { SerializedRegenerateRecoveryCodesConfirmResult } from '../../../_lib/action-types';

interface Props {
  token: string;
}

export function ConfirmRegenerateForm({ token }: Props) {
  const [state, formAction] = useFormState<
    SerializedRegenerateRecoveryCodesConfirmResult | undefined,
    FormData
  >(confirmRegenerateRecoveryCodesAction, undefined);

  if (state?.ok && state.kind === 'regenerate_confirmed' && state.recoveryCodes) {
    return (
      <RecoveryCodesModal
        codes={state.recoveryCodes}
        heading="New recovery codes"
        description="You'll see these codes only ONCE. Save them in your password manager. Your previous unused codes have been invalidated."
        acknowledgementLabel="I've saved my new recovery codes. I understand the previous codes no longer work."
        doneButtonLabel="Done"
        onDone={() => {
          window.location.href = '/account/security';
        }}
      />
    );
  }

  if (state?.ok && state.kind === 'regenerate_already_confirmed') {
    return (
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Already regenerated
          </Heading>
        </CardHeader>
        <CardContent>
          <Text>
            The new codes were displayed earlier when this link was first opened. They&apos;re not
            shown again here. Request another regenerate if needed.
          </Text>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <Heading level={2} size={4}>
          Confirm: regenerate recovery codes
        </Heading>
        <Text variant="muted">
          When you click Confirm, your unused recovery codes will be invalidated and we&apos;ll show
          you a fresh batch of 10.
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
      {pending ? 'Generating new codes…' : 'Confirm: regenerate codes'}
    </Button>
  );
}
