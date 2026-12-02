/**
 * apps/web/app/account/security/2fa/email-otp/enroll/_components/
 *   enroll-email-otp-form.tsx
 *
 * S113 — multi-state client component for the email-OTP enrollment flow:
 *   State A (send): Turnstile + "Send code" button → enrollEmailOtpAction
 *   State B (verify): "Enter the 6-digit code" form → verifyEmailOtpEnrollment-
 *                     Action (NEW Turnstile widget — distinct action label
 *                     `email_otp_enroll_verify` per S112 dispatcher)
 *   State C (recovery codes): plaintext-show-once modal → "I've saved them"
 *                             button → redirect to /account/security
 *
 * Clones the TOTP enroll-two-factor-form.tsx shape (form-action driven per
 * Q3 sign-off — TOTP-style, NOT push client-island state machine). The
 * RecoveryCodesModal is inlined matching the TOTP + regenerate-codes
 * dominant pattern; rule-of-three extraction deferred to a future refactor
 * session.
 *
 * Plaintext flow contract (S95 + S98 + S112 + S113 codification):
 *   - OTP code: server-mint via Resend email → user's inbox → user types
 *     into State B input → submits → server hashes + consumes → dropped.
 *     NEVER on the client (the form never knows the plaintext after submit).
 *   - Recovery codes: server-mint (post-verify) → State C modal → user copy/
 *     download → "I've saved them" → redirect (codes dropped from memory).
 */

'use client';

import { useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';
import { useRouter } from 'next/navigation';

import { Button, Stack, Text } from '@client/ui';

import { Turnstile } from '@/components/Turnstile';

import { RecoveryCodesModal } from '../../../_components/recovery-codes-modal';
import { enrollEmailOtpAction, verifyEmailOtpEnrollmentAction } from '../../actions';
import type {
  SerializedEnrollEmailOtpResult,
  SerializedVerifyEmailOtpEnrollmentResult,
} from '../../_lib/action-types';

interface Props {
  userEmail: string;
}

export function EnrollEmailOtpForm({ userEmail }: Props) {
  const router = useRouter();

  const [enrollState, enrollFormAction] = useFormState<
    SerializedEnrollEmailOtpResult | undefined,
    FormData
  >(enrollEmailOtpAction, undefined);

  const [verifyState, verifyFormAction] = useFormState<
    SerializedVerifyEmailOtpEnrollmentResult | undefined,
    FormData
  >(verifyEmailOtpEnrollmentAction, undefined);

  if (verifyState?.ok) {
    return (
      <RecoveryCodesModal
        codes={verifyState.recoveryCodes}
        heading="Save these recovery codes"
        description="You'll see these codes only ONCE. If you lose access to your inbox, each code lets you sign in one time. Save them in your password manager."
        acknowledgementLabel="I've saved my recovery codes somewhere safe. I understand I won't see them again."
        doneButtonLabel="I've saved them — finish setup"
        onDone={() => router.push('/account/security')}
      />
    );
  }

  if (enrollState?.ok) {
    return (
      <VerifyStep
        sentToEmail={enrollState.sentToEmail}
        expiresAt={enrollState.expiresAt}
        formAction={verifyFormAction}
        errorMessage={verifyState && !verifyState.ok ? verifyState.message : null}
      />
    );
  }

  return (
    <SendStep
      formAction={enrollFormAction}
      errorMessage={enrollState && !enrollState.ok ? enrollState.message : null}
      userEmail={userEmail}
    />
  );
}

// ---------------------------------------------------------------------------
// State A — request code
// ---------------------------------------------------------------------------

interface SendStepProps {
  formAction: (formData: FormData) => void;
  errorMessage: string | null;
  userEmail: string;
}

function SendStep({ formAction, errorMessage, userEmail }: SendStepProps) {
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);

  return (
    <form action={formAction}>
      <Stack gap={4}>
        <Text>
          Click the button below and we&apos;ll email a 6-digit code to <strong>{userEmail}</strong>
          . The code expires in 10 minutes.
        </Text>
        {errorMessage ? <ErrorBanner message={errorMessage} /> : null}
        <Turnstile
          action="email_otp_enroll"
          onVerify={(token) => setTurnstileToken(token)}
          onExpire={() => setTurnstileToken(null)}
        />
        <input type="hidden" name="cf-turnstile-response" value={turnstileToken ?? ''} />
        <SendSubmitButton disabled={!turnstileToken} />
      </Stack>
    </form>
  );
}

function SendSubmitButton({ disabled }: { disabled: boolean }) {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      variant="primary"
      size="lg"
      className="w-full"
      disabled={disabled || pending}
    >
      {pending ? 'Sending…' : 'Send setup code'}
    </Button>
  );
}

// ---------------------------------------------------------------------------
// State B — verify code
// ---------------------------------------------------------------------------

interface VerifyStepProps {
  sentToEmail: string;
  expiresAt: string;
  formAction: (formData: FormData) => void;
  errorMessage: string | null;
}

function VerifyStep({ sentToEmail, expiresAt, formAction, errorMessage }: VerifyStepProps) {
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);

  return (
    <form action={formAction}>
      <Stack gap={4}>
        <Stack gap={2}>
          <Text>
            We sent a 6-digit code to <strong>{sentToEmail}</strong>. Enter it below to finish
            setup.
          </Text>
          <Text variant="caption">
            The code expires {formatExpiry(expiresAt)}. If you don&apos;t receive it within a
            minute, check your spam folder.
          </Text>
        </Stack>

        <Stack gap={2}>
          <label htmlFor="email-otp-code">
            <Text>6-digit code:</Text>
          </label>
          <input
            id="email-otp-code"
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

        {errorMessage ? <ErrorBanner message={errorMessage} /> : null}

        <Turnstile
          action="email_otp_enroll_verify"
          onVerify={(token) => setTurnstileToken(token)}
          onExpire={() => setTurnstileToken(null)}
        />
        <input type="hidden" name="cf-turnstile-response" value={turnstileToken ?? ''} />
        <VerifySubmitButton disabled={!turnstileToken} />
      </Stack>
    </form>
  );
}

function VerifySubmitButton({ disabled }: { disabled: boolean }) {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      variant="primary"
      size="lg"
      className="w-full"
      disabled={disabled || pending}
    >
      {pending ? 'Verifying…' : 'Verify + finish setup'}
    </Button>
  );
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function ErrorBanner({ message }: { message: string }) {
  return (
    <div
      role="alert"
      className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
    >
      {message}
    </div>
  );
}

function formatExpiry(iso: string): string {
  try {
    const d = new Date(iso);
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    return `at ${hh}:${mm} UTC`;
  } catch {
    return 'soon';
  }
}
