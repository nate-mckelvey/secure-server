/**
 * apps/web/app/auth/reset-password/_components/reset-password-form.tsx
 *
 * S256 Path PE-3 — client form for the token-bearing reset page. The
 * token rides a hidden field into the POST action (the GET render is
 * read-only — S95 prefetch defense). useFormState/useFormStatus canon.
 */

'use client';

import { useFormState, useFormStatus } from 'react-dom';
import { Button, Card, CardContent, CardHeader, Heading, Input, Stack, Text } from '@client/ui';

import { resetCredentialsPasswordAction } from '../actions';
import type { SerializedResetPasswordResult } from '../_lib/action-types';

interface ResetPasswordFormProps {
  token: string;
}

export function ResetPasswordForm({ token }: ResetPasswordFormProps) {
  const [state, formAction] = useFormState<SerializedResetPasswordResult | undefined, FormData>(
    resetCredentialsPasswordAction,
    undefined
  );

  if (state?.ok) {
    return (
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Password updated
          </Heading>
        </CardHeader>
        <CardContent>
          <Stack gap={3}>
            <Text>
              Your password has been changed. For security, any other signed-in sessions have been
              signed out.
            </Text>
            <Text>
              <a href="/auth/signin">Sign in with your new password →</a>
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
          Choose a new password
        </Heading>
        <Text variant="muted">At least 8 characters.</Text>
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

            <Input
              type="password"
              name="password"
              autoComplete="new-password"
              placeholder="New password"
              aria-label="New password"
              minLength={8}
              required
            />
            <Input
              type="password"
              name="passwordConfirm"
              autoComplete="new-password"
              placeholder="Confirm new password"
              aria-label="Confirm new password"
              minLength={8}
              required
            />

            <SubmitButton />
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
      {pending ? 'Updating password…' : 'Set new password'}
    </Button>
  );
}
