/**
 * apps/web/app/account/security/2fa/email-otp/disable/_components/
 *   request-disable-email-otp-form.tsx
 *
 * S113 — Turnstile-gated request form. Submits to requestDisableEmailOtp-
 * Action which mints an account_security_tokens row (kind='email_otp_
 * disable') + sends the confirm email. On success the form renders a
 * "Check your email" view.
 */

'use client';

import { useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';

import { Button, Stack, Text } from '@client/ui';

import { Turnstile } from '@/components/Turnstile';

import { requestDisableEmailOtpAction } from '../actions';
import type { SerializedDisableEmailOtpRequestResult } from '../../_lib/action-types';

interface Props {
  userEmail: string;
}

export function RequestDisableEmailOtpForm({ userEmail }: Props) {
  const [state, formAction] = useFormState<
    SerializedDisableEmailOtpRequestResult | undefined,
    FormData
  >(requestDisableEmailOtpAction, undefined);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);

  if (state?.ok) {
    return (
      <div className="rounded-md border border-green-200 bg-green-50 px-4 py-3 text-sm">
        <Text>
          <strong>Check your email.</strong> We sent a confirmation link to{' '}
          <strong>{userEmail}</strong>. Open it within 1 hour to finish disabling email-OTP.
        </Text>
      </div>
    );
  }

  const errorMessage = state && !state.ok ? state.message : null;

  return (
    <form action={formAction}>
      <Stack gap={3}>
        {errorMessage ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          >
            {errorMessage}
          </div>
        ) : null}
        <Turnstile
          action="email_otp_disable_request"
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
      variant="destructive"
      size="lg"
      className="w-full"
      disabled={disabled || pending}
    >
      {pending ? 'Sending confirmation email…' : 'Email me the disable link'}
    </Button>
  );
}
