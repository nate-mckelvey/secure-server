/**
 * apps/web/app/auth/2fa/_components/two-factor-verify-form.tsx
 *
 * S98 — client component for the /auth/2fa verify form. Renders a
 * 6-digit numeric input by default + a "Use recovery code instead"
 * toggle that swaps the input shape to XXXX-XXXX-XXXX.
 *
 * On verify success, redirects to the callbackUrl (the original page
 * the middleware intercepted).
 */

'use client';

import { useEffect, useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';
import { useRouter } from 'next/navigation';
import { startAuthentication } from '@simplewebauthn/browser';
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';

import { Button, Card, CardContent, CardHeader, Heading, Stack, Text } from '@client/ui';

import { sendEmailOtpSignInCodeAction, verifyTwoFactorAtSignInAction } from '../actions';
import {
  generateWebauthnAuthenticationOptionsAction,
  verifyWebauthnAtSignInAction,
} from '../../../account/security/2fa/webauthn/actions';
import { generatePushChallengeAction } from '../../../account/security/2fa/push/actions';
import type { SerializedVerifyTwoFactorAtSignInResult } from '../../../account/security/2fa/_lib/action-types';
import type { SerializedSendEmailOtpSignInCodeResult } from '../../../account/security/2fa/email-otp/_lib/action-types';

interface Props {
  callbackUrl: string;
  hasWebauthnEnrolled?: boolean;
  hasPushEnrolled?: boolean;
  hasEmailOtpEnrolled?: boolean;
}

// S103 — shared "Trust this device for 30 days" checkbox. Default OFF
// (opt-in per Q4 sign-off). Reused across all 3 verify modes so the user
// makes the trust decision once regardless of which 2FA factor they use.
function TrustDeviceCheckbox({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input
        type="checkbox"
        name="trust_device"
        value="1"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
        className="size-4 rounded border-input"
      />
      <span>Trust this device for 30 days</span>
    </label>
  );
}

type Mode = 'push' | 'webauthn' | 'email_otp' | 'totp' | 'recovery_code';

export function TwoFactorVerifyForm({
  callbackUrl,
  hasWebauthnEnrolled = false,
  hasPushEnrolled = false,
  hasEmailOtpEnrolled = false,
}: Props) {
  const [state, formAction] = useFormState<
    SerializedVerifyTwoFactorAtSignInResult | undefined,
    FormData
  >(verifyTwoFactorAtSignInAction, undefined);

  // Default mode priority (S105 + S113 Q3 sign-off):
  //   Push (fastest UX when enrolled) → WebAuthn (strongest security) →
  //   Email-OTP (only mode for email-OTP-only users) → TOTP (universal) →
  //   Recovery code (last resort).
  const [mode, setMode] = useState<Mode>(
    hasPushEnrolled
      ? 'push'
      : hasWebauthnEnrolled
        ? 'webauthn'
        : hasEmailOtpEnrolled
          ? 'email_otp'
          : 'totp'
  );
  const router = useRouter();
  const [webauthnError, setWebauthnError] = useState<string | null>(null);
  const [webauthnInFlight, setWebauthnInFlight] = useState(false);
  const [webauthnVerified, setWebauthnVerified] = useState(false);
  // S105 — push challenge state.
  const [pushError, setPushError] = useState<string | null>(null);
  const [pushChallengeInFlight, setPushChallengeInFlight] = useState(false);
  const [pushMatchNumber, setPushMatchNumber] = useState<number | null>(null);
  // S103 — shared trust-device opt-in (Q4 sign-off — default OFF).
  const [trustDevice, setTrustDevice] = useState(false);
  // S113 — email-OTP two-state machine. State A: send the code; State B:
  // enter the 6-digit code received via email. The send action is its own
  // Server Action; verify routes through verifyTwoFactorAtSignInAction with
  // mode='email_otp' (the S112 dispatcher branch).
  const [emailOtpSendResult, setEmailOtpSendResult] =
    useState<SerializedSendEmailOtpSignInCodeResult | null>(null);
  const [emailOtpSendInFlight, setEmailOtpSendInFlight] = useState(false);

  async function onEmailOtpSend() {
    setEmailOtpSendInFlight(true);
    try {
      const result = await sendEmailOtpSignInCodeAction(undefined, new FormData());
      setEmailOtpSendResult(result);
    } catch (err) {
      setEmailOtpSendResult({
        ok: false,
        name: 'EmailOtpSendUnknownError',
        message: err instanceof Error ? err.message : 'Could not send the email-OTP code.',
      });
    } finally {
      setEmailOtpSendInFlight(false);
    }
  }

  async function onPushChallenge() {
    setPushError(null);
    setPushMatchNumber(null);
    setPushChallengeInFlight(true);
    try {
      const result = await generatePushChallengeAction(undefined, new FormData());
      if (!result.ok) {
        setPushError(result.message);
        return;
      }
      setPushMatchNumber(result.matchNumber);
      // The /api/auth/push-verify route flips requires2faVerification on
      // the JWT; we poll for that flip by refreshing periodically. Cap at
      // 5 polls (10s total) before suggesting the user pick another mode.
      let polls = 0;
      const poll = async (): Promise<void> => {
        if (polls++ >= 5) return;
        await new Promise((r) => setTimeout(r, 2000));
        router.refresh();
        // After refresh, the loader re-evaluates requires2faVerification.
        // If the server flipped the flag, the user gets redirected by the
        // middleware on the next request. We don't have direct visibility
        // here; the verified state is observed via router.replace below
        // if the SW polls back.
        await poll();
      };
      void poll();
    } catch (err) {
      setPushError(err instanceof Error ? err.message : 'Could not start the push challenge.');
    } finally {
      setPushChallengeInFlight(false);
    }
  }

  async function onWebauthnTap() {
    setWebauthnError(null);
    setWebauthnInFlight(true);
    try {
      const optsResult = await generateWebauthnAuthenticationOptionsAction(
        undefined,
        new FormData()
      );
      if (!optsResult.ok) {
        setWebauthnError(optsResult.message);
        return;
      }
      const optionsJSON = optsResult.optionsJSON as PublicKeyCredentialRequestOptionsJSON;
      const assertion = await startAuthentication({ optionsJSON });

      const formData = new FormData();
      formData.set('authentication_response', JSON.stringify(assertion));
      if (trustDevice) formData.set('trust_device', '1');
      const verifyResult = await verifyWebauthnAtSignInAction(undefined, formData);
      if (!verifyResult.ok) {
        setWebauthnError(verifyResult.message);
        return;
      }
      setWebauthnVerified(true);
      router.replace(callbackUrl);
      router.refresh();
    } catch (err) {
      setWebauthnError(
        err instanceof Error ? err.message : 'Could not complete the security-key prompt.'
      );
    } finally {
      setWebauthnInFlight(false);
    }
  }

  useEffect(() => {
    if (state?.ok) {
      // Redirect to the original destination on success.
      router.replace(callbackUrl);
      router.refresh();
    }
  }, [state, router, callbackUrl]);

  if (state?.ok) {
    return (
      <Card>
        <CardHeader>
          <Heading level={3} size={5}>
            Verified
          </Heading>
        </CardHeader>
        <CardContent>
          <Text>
            Redirecting you back…
            {state.kind === 'recovery_code_used' && typeof state.remainingRecoveryCodes === 'number'
              ? ` (${state.remainingRecoveryCodes} recovery code${state.remainingRecoveryCodes === 1 ? '' : 's'} remaining)`
              : ''}
          </Text>
        </CardContent>
      </Card>
    );
  }

  if (mode === 'push') {
    return (
      <Stack gap={4}>
        <Text>
          We&apos;ll send a push notification to your enrolled devices. Tap the matching number
          shown below to approve sign-in.
        </Text>
        {pushMatchNumber !== null ? (
          <div className="rounded-md border-2 border-primary bg-primary/5 px-6 py-4 text-center">
            <Text variant="caption">Tap this number on your device:</Text>
            <div className="text-5xl font-mono font-bold tracking-widest">
              {String(pushMatchNumber).padStart(2, '0')}
            </div>
          </div>
        ) : null}
        {pushError ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          >
            {pushError}
          </div>
        ) : null}
        <TrustDeviceCheckbox
          checked={trustDevice}
          onChange={setTrustDevice}
          disabled={pushChallengeInFlight}
        />
        <Button
          type="button"
          variant="primary"
          size="lg"
          className="w-full"
          onClick={onPushChallenge}
          disabled={pushChallengeInFlight}
        >
          {pushChallengeInFlight
            ? 'Sending push…'
            : pushMatchNumber !== null
              ? 'Resend push'
              : 'Send push notification'}
        </Button>
        <Stack gap={1} align="center">
          {hasWebauthnEnrolled ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => setMode('webauthn')}>
              Use a security key instead
            </Button>
          ) : null}
          <Button type="button" variant="ghost" size="sm" onClick={() => setMode('totp')}>
            Use authenticator app code instead
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setMode('recovery_code')}>
            Use a recovery code instead
          </Button>
        </Stack>
      </Stack>
    );
  }

  if (mode === 'webauthn') {
    return (
      <Stack gap={4}>
        <Text>Tap your security key (YubiKey, Touch ID, Windows Hello, etc.) to verify.</Text>
        {webauthnError ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          >
            {webauthnError}
          </div>
        ) : null}
        <TrustDeviceCheckbox
          checked={trustDevice}
          onChange={setTrustDevice}
          disabled={webauthnInFlight || webauthnVerified}
        />
        <Button
          type="button"
          variant="primary"
          size="lg"
          className="w-full"
          onClick={onWebauthnTap}
          disabled={webauthnInFlight || webauthnVerified}
        >
          {webauthnVerified
            ? 'Verified — redirecting…'
            : webauthnInFlight
              ? 'Waiting for security key…'
              : 'Tap your security key'}
        </Button>
        <Stack gap={1} align="center">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setMode('totp')}
            disabled={webauthnInFlight}
          >
            Use authenticator app code instead
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setMode('recovery_code')}
            disabled={webauthnInFlight}
          >
            Use a recovery code instead
          </Button>
        </Stack>
      </Stack>
    );
  }

  if (mode === 'email_otp') {
    // S113 — TWO-STATE email-OTP sign-in: send code → enter code.
    // State A: not yet sent → "Send a code" button.
    // State B: code sent → 6-digit input + verify submit.
    const sendError =
      emailOtpSendResult && !emailOtpSendResult.ok ? emailOtpSendResult.message : null;
    const codeSent = emailOtpSendResult?.ok === true;
    if (!codeSent) {
      return (
        <Stack gap={4}>
          <Text>
            We&apos;ll email a 6-digit code to your account address. The code expires in 10 minutes.
          </Text>
          {sendError ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
            >
              {sendError}
            </div>
          ) : null}
          <Button
            type="button"
            variant="primary"
            size="lg"
            className="w-full"
            onClick={onEmailOtpSend}
            disabled={emailOtpSendInFlight}
          >
            {emailOtpSendInFlight ? 'Sending…' : 'Email me a code'}
          </Button>
          <Stack gap={1} align="center">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setMode('recovery_code')}
              disabled={emailOtpSendInFlight}
            >
              Use a recovery code instead
            </Button>
          </Stack>
        </Stack>
      );
    }
    return (
      <form action={formAction}>
        <Stack gap={4}>
          <input type="hidden" name="mode" value="email_otp" />
          <Text>
            We sent a 6-digit code to{' '}
            <strong>{emailOtpSendResult.ok ? emailOtpSendResult.sentToEmail : ''}</strong>. Enter it
            below to finish signing in.
          </Text>
          <Stack gap={2}>
            <label htmlFor="signin-email-otp-code">
              <Text>6-digit code:</Text>
            </label>
            <input
              id="signin-email-otp-code"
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
          {state && !state.ok ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
            >
              {state.message}
            </div>
          ) : null}
          <TrustDeviceCheckbox checked={trustDevice} onChange={setTrustDevice} />
          <EmailOtpSubmitButton />
          <Stack gap={1} align="center">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setEmailOtpSendResult(null);
              }}
            >
              Send a fresh code
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setMode('recovery_code')}
            >
              Use a recovery code instead
            </Button>
          </Stack>
        </Stack>
      </form>
    );
  }

  return (
    <form action={formAction}>
      <Stack gap={4}>
        <input type="hidden" name="mode" value={mode} />

        {mode === 'totp' ? (
          <Stack gap={2}>
            <label htmlFor="signin-totp-code">
              <Text>6-digit code from your authenticator app:</Text>
            </label>
            <input
              id="signin-totp-code"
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
            <label htmlFor="signin-recovery-code">
              <Text>Recovery code:</Text>
            </label>
            <input
              id="signin-recovery-code"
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

        {state && !state.ok ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          >
            {state.message}
          </div>
        ) : null}

        <TrustDeviceCheckbox checked={trustDevice} onChange={setTrustDevice} />

        <SubmitButton mode={mode} />

        <Stack gap={1} align="center">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setMode(mode === 'totp' ? 'recovery_code' : 'totp')}
          >
            {mode === 'totp' ? 'Use a recovery code instead' : 'Use authenticator app instead'}
          </Button>
          {hasWebauthnEnrolled ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => setMode('webauthn')}>
              Use a security key instead
            </Button>
          ) : null}
        </Stack>
      </Stack>
    </form>
  );
}

function SubmitButton({ mode }: { mode: Mode }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" variant="primary" size="lg" className="w-full" disabled={pending}>
      {pending ? 'Verifying…' : mode === 'totp' ? 'Verify code' : 'Use recovery code'}
    </Button>
  );
}

function EmailOtpSubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" variant="primary" size="lg" className="w-full" disabled={pending}>
      {pending ? 'Verifying…' : 'Verify code'}
    </Button>
  );
}
