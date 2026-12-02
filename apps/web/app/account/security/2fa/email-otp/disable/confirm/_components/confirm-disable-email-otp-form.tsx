/**
 * apps/web/app/account/security/2fa/email-otp/disable/confirm/_components/
 *   confirm-disable-email-otp-form.tsx
 *
 * S113 — confirm-phase client form. Two sub-modes:
 *   - 'email_otp' (default): user clicks "Send me a fresh code" → calls
 *     sendEmailOtpSignInCodeAction (S112-exported from auth/2fa/actions.ts)
 *     → user receives email → enters code → submits to confirm action.
 *   - 'recovery_code': user enters a recovery code directly → submits to
 *     confirm action.
 *
 * The confirm action redeems the token + verifies the second factor + runs
 * the disable cascade. On success, the form renders a "Disabled" view +
 * provides a link back to /account/security.
 */

'use client';

import { useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';
import { useRouter } from 'next/navigation';

import { Button, Stack, Text } from '@client/ui';

import { sendEmailOtpSignInCodeAction } from '@/app/auth/2fa/actions';

import { confirmDisableEmailOtpAction } from '../actions';
import type {
  EmailOtpDisableMethod,
  SerializedDisableEmailOtpConfirmResult,
  SerializedSendEmailOtpSignInCodeResult,
} from '../../../_lib/action-types';

interface Props {
  token: string;
}

export function ConfirmDisableEmailOtpForm({ token }: Props) {
  const [state, formAction] = useFormState<
    SerializedDisableEmailOtpConfirmResult | undefined,
    FormData
  >(confirmDisableEmailOtpAction, undefined);
  const router = useRouter();

  const [mode, setMode] = useState<EmailOtpDisableMethod>('email_otp');
  const [sendResult, setSendResult] = useState<SerializedSendEmailOtpSignInCodeResult | null>(null);
  const [sendInFlight, setSendInFlight] = useState(false);

  async function onSend() {
    setSendInFlight(true);
    try {
      const result = await sendEmailOtpSignInCodeAction(undefined, new FormData());
      setSendResult(result);
    } catch (err) {
      setSendResult({
        ok: false,
        name: 'EmailOtpSendUnknownError',
        message: err instanceof Error ? err.message : 'Could not send the email-OTP code.',
      });
    } finally {
      setSendInFlight(false);
    }
  }

  if (state?.ok) {
    return (
      <Stack gap={4}>
        <div className="rounded-md border border-green-200 bg-green-50 px-4 py-3">
          <Text>
            <strong>Email-OTP disabled.</strong> Your two-factor authentication is now off. All
            other sessions have been signed out. You can re-enroll any time from{' '}
            <a href="/account/security" className="underline">
              account security
            </a>
            .
          </Text>
        </div>
        <Button
          type="button"
          variant="primary"
          size="lg"
          onClick={() => router.push('/account/security')}
        >
          Back to account security
        </Button>
      </Stack>
    );
  }

  const errorMessage = state && !state.ok ? state.message : null;

  return (
    <form action={formAction}>
      <Stack gap={4}>
        <input type="hidden" name="token" value={token} />
        <input type="hidden" name="mode" value={mode} />

        {mode === 'email_otp' ? (
          <Stack gap={3}>
            {sendResult?.ok ? (
              <Text>
                We sent a 6-digit code to <strong>{sendResult.sentToEmail}</strong>. Enter it below.
              </Text>
            ) : (
              <Text>
                Click below and we&apos;ll email a fresh 6-digit code to verify it&apos;s you.
              </Text>
            )}
            {sendResult && !sendResult.ok ? (
              <div
                role="alert"
                className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
              >
                {sendResult.message}
              </div>
            ) : null}
            {sendResult?.ok ? (
              <Stack gap={2}>
                <label htmlFor="confirm-email-otp-code">
                  <Text>6-digit code:</Text>
                </label>
                <input
                  id="confirm-email-otp-code"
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
              <Button
                type="button"
                variant="secondary"
                size="lg"
                onClick={onSend}
                disabled={sendInFlight}
              >
                {sendInFlight ? 'Sending…' : 'Email me a fresh code'}
              </Button>
            )}
          </Stack>
        ) : (
          <Stack gap={2}>
            <label htmlFor="confirm-recovery-code">
              <Text>Recovery code:</Text>
            </label>
            <input
              id="confirm-recovery-code"
              type="text"
              autoComplete="off"
              name="recovery_code"
              required
              autoFocus
              className="rounded-md border bg-background px-3 py-2 text-lg font-mono tracking-wider text-center uppercase"
              placeholder="XXXX-XXXX-XXXX"
            />
            <Text variant="caption">
              Each recovery code only works once. After using one, save your remaining codes safely.
            </Text>
          </Stack>
        )}

        {errorMessage ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          >
            {errorMessage}
          </div>
        ) : null}

        {mode === 'recovery_code' || sendResult?.ok ? <SubmitButton mode={mode} /> : null}

        <Stack gap={1} align="center">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setMode(mode === 'email_otp' ? 'recovery_code' : 'email_otp');
              setSendResult(null);
            }}
          >
            {mode === 'email_otp' ? 'Use a recovery code instead' : 'Use email-OTP instead'}
          </Button>
        </Stack>
      </Stack>
    </form>
  );
}

function SubmitButton({ mode }: { mode: EmailOtpDisableMethod }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" variant="destructive" size="lg" className="w-full" disabled={pending}>
      {pending
        ? 'Disabling…'
        : mode === 'email_otp'
          ? 'Verify code + disable email-OTP'
          : 'Use recovery code + disable email-OTP'}
    </Button>
  );
}
