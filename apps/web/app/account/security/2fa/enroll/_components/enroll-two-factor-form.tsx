/**
 * apps/web/app/account/security/2fa/enroll/_components/enroll-two-factor-form.tsx
 *
 * S98 — multi-step client component for the 2FA enrollment flow:
 *   Step 1: Turnstile + "Generate code" button → enrollTwoFactorAction
 *   Step 2: QR + base32 text + verify code input → verifyTwoFactorEnrollmentAction
 *   Step 3: Recovery codes plaintext-show-once modal → "I've saved them"
 *           button → redirect to /account/security
 *
 * QR rendering uses the canonical `qrcode` npm dep (Q3 sign-off) — renders
 * to a data URL on the client. Server-side render would push the SVG
 * down on every nav; client-side keeps the SSR payload light.
 *
 * The base32 secret round-trips through a hidden form field on step 2.
 * The secret is already naked in the QR code's otpauth URI (visible to
 * anyone with DOM access) so round-tripping is not an additional exposure.
 *
 * Plaintext flow contract:
 *   - base32 secret: server-mint → client display (QR + text) → form
 *     hidden field → server verify + encrypt + persist → dropped.
 *   - recovery codes: server-mint (post-verify) → client modal → user
 *     copy/download → "I've saved them" → page redirect (codes are
 *     dropped from in-memory state on redirect).
 */

'use client';

import { useEffect, useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';
import { useRouter } from 'next/navigation';
import QRCode from 'qrcode';

import { Button, Stack, Text } from '@client/ui';

import { Turnstile } from '@/components/Turnstile';

import { RecoveryCodesModal } from '../../_components/recovery-codes-modal';
import { enrollTwoFactorAction, verifyTwoFactorEnrollmentAction } from '../actions';
import type {
  SerializedEnrollTwoFactorResult,
  SerializedVerifyTwoFactorEnrollmentResult,
} from '../../_lib/action-types';

interface Props {
  userEmail: string;
}

export function EnrollTwoFactorForm({ userEmail }: Props) {
  const router = useRouter();

  const [enrollState, enrollFormAction] = useFormState<
    SerializedEnrollTwoFactorResult | undefined,
    FormData
  >(enrollTwoFactorAction, undefined);

  const [verifyState, verifyFormAction] = useFormState<
    SerializedVerifyTwoFactorEnrollmentResult | undefined,
    FormData
  >(verifyTwoFactorEnrollmentAction, undefined);

  if (verifyState?.ok) {
    return (
      <RecoveryCodesModal
        codes={verifyState.recoveryCodes}
        heading="Save these recovery codes"
        description="You'll see these codes only ONCE. If you lose access to your authenticator app, each code lets you sign in one time. Save them in your password manager."
        acknowledgementLabel="I've saved my recovery codes somewhere safe. I understand I won't see them again."
        doneButtonLabel="I've saved them — finish setup"
        onDone={() => router.push('/account/security')}
      />
    );
  }

  if (enrollState?.ok) {
    return (
      <VerifyStep
        userEmail={userEmail}
        base32Secret={enrollState.base32Secret}
        otpauthUri={enrollState.otpauthUri}
        formAction={verifyFormAction}
        errorMessage={verifyState && !verifyState.ok ? verifyState.message : null}
      />
    );
  }

  return (
    <EnrollStep
      formAction={enrollFormAction}
      errorMessage={enrollState && !enrollState.ok ? enrollState.message : null}
      userEmail={userEmail}
    />
  );
}

// ---------------------------------------------------------------------------
// Step 1 — enroll trigger
// ---------------------------------------------------------------------------

interface EnrollStepProps {
  formAction: (formData: FormData) => void;
  errorMessage: string | null;
  userEmail: string;
}

function EnrollStep({ formAction, errorMessage, userEmail }: EnrollStepProps) {
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);

  return (
    <form action={formAction}>
      <Stack gap={4}>
        <Text>
          You&apos;ll need an authenticator app installed on your phone. Click the button below to
          generate a new secret for <strong>{userEmail}</strong>.
        </Text>
        {errorMessage ? <ErrorBanner message={errorMessage} /> : null}
        <Turnstile
          action="totp_enroll"
          onVerify={(token) => setTurnstileToken(token)}
          onExpire={() => setTurnstileToken(null)}
        />
        <input type="hidden" name="cf-turnstile-response" value={turnstileToken ?? ''} />
        <EnrollSubmitButton disabled={!turnstileToken} />
      </Stack>
    </form>
  );
}

function EnrollSubmitButton({ disabled }: { disabled: boolean }) {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      variant="primary"
      size="lg"
      className="w-full"
      disabled={disabled || pending}
    >
      {pending ? 'Generating…' : 'Generate setup code'}
    </Button>
  );
}

// ---------------------------------------------------------------------------
// Step 2 — QR + verify
// ---------------------------------------------------------------------------

interface VerifyStepProps {
  userEmail: string;
  base32Secret: string;
  otpauthUri: string;
  formAction: (formData: FormData) => void;
  errorMessage: string | null;
}

function VerifyStep({
  userEmail,
  base32Secret,
  otpauthUri,
  formAction,
  errorMessage,
}: VerifyStepProps) {
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(otpauthUri, { width: 240, margin: 1 })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        // QR render failure is non-fatal — the base32 fallback is
        // displayed alongside. The user can still enroll by manual entry.
      });
    return () => {
      cancelled = true;
    };
  }, [otpauthUri]);

  return (
    <form action={formAction}>
      <Stack gap={4}>
        <Stack gap={2}>
          <Text>
            Scan this QR code with your authenticator app. If you can&apos;t scan, copy the secret
            text instead.
          </Text>
          <div className="flex flex-col items-center gap-3 rounded-md border bg-card px-4 py-6">
            {qrDataUrl ? (
              <img src={qrDataUrl} alt="2FA setup QR code" width={240} height={240} />
            ) : (
              <div className="h-[240px] w-[240px] animate-pulse rounded-md bg-muted" />
            )}
            <Text variant="caption" className="font-mono text-center break-all">
              {base32Secret}
            </Text>
            <Text variant="caption" className="text-center">
              Account: <strong>{userEmail}</strong>
            </Text>
          </div>
        </Stack>

        <Stack gap={2}>
          <label htmlFor="totp-code">
            <Text>Enter the 6-digit code from your authenticator app:</Text>
          </label>
          <input
            id="totp-code"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            name="code"
            pattern="\d{6}"
            maxLength={6}
            required
            className="rounded-md border bg-background px-3 py-2 text-2xl font-mono tracking-widest text-center"
            placeholder="000000"
          />
        </Stack>

        {errorMessage ? <ErrorBanner message={errorMessage} /> : null}

        <input type="hidden" name="base32_secret" value={base32Secret} />
        <Turnstile
          action="totp_enroll_verify"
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
// Shared error banner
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
