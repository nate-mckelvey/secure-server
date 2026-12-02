/**
 * apps/web/app/account/security/_components/request-force-reauth-form.tsx
 *
 * S97 — client component for the request-phase form at /account/security.
 * Wires the Turnstile widget into the Server Action, which then mints a
 * token + sends the confirm email.
 *
 * The Turnstile callback stamps the response value into the hidden
 * `cf-turnstile-response` input that ships with the form submit. The
 * server-side action re-verifies the response value via the
 * /siteverify Cloudflare endpoint per the
 * apps/web/app/api/turnstile/verify/route.ts pattern.
 */

'use client';

import { useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';

import { Button, Card, CardContent, CardHeader, Heading, Stack, Text } from '@client/ui';

import { Turnstile } from '@/components/Turnstile';

import { requestSelfServiceForceReauthAction } from '../actions';
import type { SerializedRequestForceReauthResult } from '../_lib/action-types';

interface RequestForceReauthFormProps {
  userEmail: string;
}

export function RequestForceReauthForm({ userEmail }: RequestForceReauthFormProps) {
  const [state, formAction] = useFormState<
    SerializedRequestForceReauthResult | undefined,
    FormData
  >(requestSelfServiceForceReauthAction, undefined);

  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);

  if (state?.ok) {
    return <SuccessBanner userEmail={userEmail} expiresAt={state.expiresAt} />;
  }

  return (
    <form action={formAction}>
      <Stack gap={4}>
        {state && !state.ok ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          >
            {state.message}
          </div>
        ) : null}

        <Turnstile
          action="force_reauth_request"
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
      {pending ? 'Sending confirmation email…' : 'Sign me out of all other sessions'}
    </Button>
  );
}

function SuccessBanner({ userEmail, expiresAt }: { userEmail: string; expiresAt: string }) {
  return (
    <Card>
      <CardHeader>
        <Heading level={3} size={5}>
          Check your email
        </Heading>
      </CardHeader>
      <CardContent>
        <Stack gap={3}>
          <Text>
            We sent a confirmation link to <strong>{userEmail}</strong>. Click the link within the
            next hour to complete the sign-out. Your other devices stay signed in until you confirm.
          </Text>
          <Text variant="caption">(Link expires {formatExpiry(expiresAt)}.)</Text>
        </Stack>
      </CardContent>
    </Card>
  );
}

function formatExpiry(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  } catch {
    return iso;
  }
}
