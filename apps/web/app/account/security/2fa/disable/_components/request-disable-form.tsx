/**
 * apps/web/app/account/security/2fa/disable/_components/request-disable-form.tsx
 *
 * S98 — request-phase form for the disable-2FA email-confirm flow.
 * Clones the S97 request-force-reauth-form shape.
 */

'use client';

import { useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';

import { Button, Card, CardContent, CardHeader, Heading, Stack, Text } from '@client/ui';

import { Turnstile } from '@/components/Turnstile';

import { requestDisableTwoFactorAction } from '../actions';
import type { SerializedDisableTwoFactorRequestResult } from '../../_lib/action-types';

interface Props {
  userEmail: string;
}

export function RequestDisableTwoFactorForm({ userEmail }: Props) {
  const [state, formAction] = useFormState<
    SerializedDisableTwoFactorRequestResult | undefined,
    FormData
  >(requestDisableTwoFactorAction, undefined);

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
            We sent a confirmation link to <strong>{userEmail}</strong>. Click the link within the
            next hour to disable two-factor authentication.
          </Text>
        </CardContent>
      </Card>
    );
  }

  return (
    <form action={formAction}>
      <Stack gap={4}>
        <Text>
          We&apos;ll email <strong>{userEmail}</strong> a confirmation link. Click it within 1 hour
          to complete disabling 2FA. Your other sessions will also be signed out as a security
          precaution.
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
          action="totp_disable_request"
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
      {pending ? 'Sending confirmation email…' : 'Send disable confirmation email'}
    </Button>
  );
}
