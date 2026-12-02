/**
 * apps/web/app/account/security/2fa/disable/confirm/_components/confirm-disable-form.tsx
 *
 * S98 original / S99 — public confirm form for the disable-2FA email-confirm
 * flow. NESTED stepped-up authentication: requires BOTH the email-confirm
 * link (proves email control) AND a fresh second factor (TOTP code or
 * recovery code) before disabling 2FA. Closes NEW carry-95.
 *
 * Per Q-batch sign-off: when the user has 0 unused recovery codes AND
 * cannot access their authenticator, the form points them to support —
 * the carry-93 admin force-disable path is the canonical escape hatch.
 * Codifies "self-service disable always requires a working second factor."
 */

'use client';

import { useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';
import { Button, Card, CardContent, CardHeader, Heading, Stack, Text } from '@client/ui';

import { confirmDisableTwoFactorAction } from '../actions';
import type { SerializedDisableTwoFactorConfirmResult } from '../../../_lib/action-types';

interface Props {
  token: string;
  /** Count of unused recovery codes the user has remaining. When 0, the
   * recovery-code path is suppressed + the support link is highlighted. */
  recoveryCodesRemaining: number;
}

type Mode = 'totp' | 'recovery_code';

export function ConfirmDisableTwoFactorForm({ token, recoveryCodesRemaining }: Props) {
  const [state, formAction] = useFormState<
    SerializedDisableTwoFactorConfirmResult | undefined,
    FormData
  >(confirmDisableTwoFactorAction, undefined);

  const [mode, setMode] = useState<Mode>('totp');
  const recoveryCodesExhausted = recoveryCodesRemaining <= 0;

  if (state?.ok) return <SuccessBanner state={state} />;

  return (
    <Card>
      <CardHeader>
        <Heading level={2} size={4}>
          Confirm: disable two-factor authentication
        </Heading>
        <Text variant="muted">
          We need both your email confirmation AND a fresh second factor before disabling 2FA. This
          is intentional friction — your account is more secure this way.
        </Text>
      </CardHeader>
      <CardContent>
        <form action={formAction}>
          <input type="hidden" name="token" value={token} />
          <input type="hidden" name="mode" value={mode} />

          <Stack gap={4}>
            {mode === 'totp' ? (
              <Stack gap={2}>
                <label htmlFor="disable-totp-code">
                  <Text>6-digit code from your authenticator app:</Text>
                </label>
                <input
                  id="disable-totp-code"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  name="code"
                  pattern="\d{6}"
                  maxLength={6}
                  required
                  autoFocus
                  className="rounded-md border bg-background px-3 py-2 text-2xl font-mono tracking-widest text-center"
                  placeholder="000000"
                />
              </Stack>
            ) : (
              <Stack gap={2}>
                <label htmlFor="disable-recovery-code">
                  <Text>Recovery code:</Text>
                </label>
                <input
                  id="disable-recovery-code"
                  type="text"
                  autoComplete="off"
                  name="recovery_code"
                  required
                  autoFocus
                  className="rounded-md border bg-background px-3 py-2 text-lg font-mono tracking-wider text-center uppercase"
                  placeholder="XXXX-XXXX-XXXX"
                />
                <Text variant="caption">
                  Each recovery code only works once. Using one here also consumes it for sign-in.
                </Text>
              </Stack>
            )}

            {state && !state.ok ? (
              <div
                role="alert"
                className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
              >
                {state.message}
              </div>
            ) : null}

            <ConfirmButton mode={mode} />

            {recoveryCodesExhausted && mode === 'totp' ? (
              <Text variant="caption" className="text-center">
                You have no recovery codes left. If you can&apos;t access your authenticator,{' '}
                <a href="mailto:support@example.com?subject=Disable%202FA%20-%20cannot%20access%20second%20factor">
                  contact support
                </a>{' '}
                to disable 2FA.
              </Text>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setMode(mode === 'totp' ? 'recovery_code' : 'totp')}
                disabled={mode === 'totp' && recoveryCodesExhausted}
              >
                {mode === 'totp' ? 'Use a recovery code instead' : 'Use authenticator app instead'}
              </Button>
            )}

            <Text variant="caption" className="text-center">
              If you didn&apos;t request this, close this page. Nothing happens unless you submit a
              valid second-factor code.
            </Text>
          </Stack>
        </form>
      </CardContent>
    </Card>
  );
}

function ConfirmButton({ mode }: { mode: Mode }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" variant="primary" size="lg" className="w-full" disabled={pending}>
      {pending
        ? 'Disabling 2FA…'
        : mode === 'totp'
          ? 'Verify code + disable 2FA'
          : 'Use recovery code + disable 2FA'}
    </Button>
  );
}

function SuccessBanner({ state }: { state: SerializedDisableTwoFactorConfirmResult }) {
  if (!state.ok) return null;
  return (
    <Card>
      <CardHeader>
        <Heading level={2} size={4}>
          Two-factor authentication disabled
        </Heading>
      </CardHeader>
      <CardContent>
        <Stack gap={3}>
          <Text>
            We&apos;ve disabled 2FA on your account. Your other sessions have been signed out as a
            security precaution.
          </Text>
          <Text variant="muted">
            You can re-enable 2FA any time from{' '}
            <a href="/account/security">your security settings</a>.
          </Text>
          {state.kind === 'disable_already_confirmed' ? (
            <Text variant="caption">(This confirmation was already processed previously.)</Text>
          ) : null}
        </Stack>
      </CardContent>
    </Card>
  );
}
