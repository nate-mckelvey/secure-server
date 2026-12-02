/**
 * apps/web/app/auth/forgot-password/_components/forgot-password-form.tsx
 *
 * S256 Path PE-3 — client form for the public forgot-password page.
 * useFormState/useFormStatus pattern (S77/S95/S97 canon).
 *
 * The success view is the CONSTANT-RESPONSE copy: it renders identically
 * whether or not an account exists for the submitted email (the action
 * guarantees the same result object either way).
 */

'use client';

import { useFormState, useFormStatus } from 'react-dom';
import { Button, Card, CardContent, CardHeader, Heading, Input, Stack, Text } from '@client/ui';

import { requestCredentialsPasswordResetAction } from '../actions';
import type { SerializedRequestPasswordResetResult } from '../_lib/action-types';

export function ForgotPasswordForm() {
  const [state, formAction] = useFormState<
    SerializedRequestPasswordResetResult | undefined,
    FormData
  >(requestCredentialsPasswordResetAction, undefined);

  if (state?.ok) {
    return (
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Check your email
          </Heading>
        </CardHeader>
        <CardContent>
          <Stack gap={3}>
            <Text>
              If an account exists for that email address, we&apos;ve sent a password-reset link.
              The link is valid for one hour.
            </Text>
            <Text variant="muted">
              Didn&apos;t get it? Check your spam folder, or make sure you entered the email you use
              to sign in to Client Portal.
            </Text>
          </Stack>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <Heading level={2} size={4}>
          Forgot your password?
        </Heading>
        <Text variant="muted">
          Enter your account email and we&apos;ll send you a link to set a new password.
        </Text>
      </CardHeader>
      <CardContent>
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

            <Input
              type="email"
              name="email"
              autoComplete="email"
              placeholder="you@company.com"
              aria-label="Email"
              required
            />

            <SubmitButton />

            <Text variant="caption" className="text-center">
              Remembered it after all? <a href="/auth/signin">Back to sign-in</a>.
            </Text>
          </Stack>
        </form>
      </CardContent>
    </Card>
  );
}

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" variant="primary" size="lg" className="w-full" disabled={pending}>
      {pending ? 'Sending…' : 'Send reset link'}
    </Button>
  );
}
