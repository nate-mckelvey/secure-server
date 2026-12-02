/**
 * apps/web/app/account/security/2fa/regenerate-codes/_components/request-regenerate-form.tsx
 *
 * S98 — request-phase form clone for regenerate-recovery-codes flow.
 */

'use client';

import { useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';

import { Button, Card, CardContent, CardHeader, Heading, Stack, Text } from '@client/ui';

import { Turnstile } from '@/components/Turnstile';

import { requestRegenerateRecoveryCodesAction } from '../actions';
import type { SerializedRegenerateRecoveryCodesRequestResult } from '../../_lib/action-types';

interface Props {
  userEmail: string;
}

export function RequestRegenerateForm({ userEmail }: Props) {
  const [state, formAction] = useFormState<
    SerializedRegenerateRecoveryCodesRequestResult | undefined,
    FormData
  >(requestRegenerateRecoveryCodesAction, undefined);

  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);

  if (state?.ok) {
    return (
      <Card>
        <CardHeader>
          <Heading level={3} size={5}>
            Check your email
          </Heading>
        </CardHeader>
        <CardContent>
          <Text>
            We sent a confirmation link to <strong>{userEmail}</strong>. Click it within the next
            hour to regenerate your recovery codes.
          </Text>
        </CardContent>
      </Card>
    );
  }

  return (
    <form action={formAction}>
      <Stack gap={4}>
        <Text>
          We&apos;ll email <strong>{userEmail}</strong> a confirmation link. Clicking it invalidates
          all your unused recovery codes and generates a new batch of 10.
        </Text>
        {state && !state.ok ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          >
            {state.message}
          </div>
        ) : null}
        <Turnstile
          action="totp_regenerate_request"
          onVerify={(token) => setTurnstileToken(token)}
          onExpire={() => setTurnstileToken(null)}
        />
        <input type="hidden" name="cf-turnstile-response" value={turnstileToken ?? ''} />
        <SubmitButton disabled={!turnstileToken} />
      </Stack>
    </form>
  );
}

function SubmitButton({ disabled }: { disabled: boolean }) {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      variant="primary"
      size="lg"
      className="w-full"
      disabled={disabled || pending}
    >
      {pending ? 'Sending confirmation email…' : 'Send confirmation email'}
    </Button>
  );
}
