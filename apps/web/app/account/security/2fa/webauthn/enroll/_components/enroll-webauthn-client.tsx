/**
 * apps/web/app/account/security/2fa/webauthn/enroll/_components/enroll-webauthn-client.tsx
 *
 * S102 — Multi-step client component for the WebAuthn enrollment flow:
 *   Step 1: Turnstile + "Get started" → generateWebauthnRegistrationOptionsAction
 *   Step 2: navigator.credentials.create() via @simplewebauthn/browser
 *           startRegistration → POST attestation + device name →
 *           verifyWebauthnRegistrationAction
 *   Step 3: "Enrolled — your security key is active" → redirect to
 *           /account/security
 *
 * Browser API note: the call to startRegistration is what actually shows
 * the browser's WebAuthn modal. The server cannot trigger this; it must
 * happen in response to a user gesture inside the client component.
 */

'use client';

import { useState, type FormEvent } from 'react';
import { useFormState } from 'react-dom';
import { useRouter } from 'next/navigation';
import { startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';

import { Button, Heading, Stack, Text } from '@client/ui';

import { Turnstile } from '@/components/Turnstile';

import {
  generateWebauthnRegistrationOptionsAction,
  verifyWebauthnRegistrationAction,
} from '../../actions';
import type {
  SerializedGenerateWebauthnRegistrationOptionsResult,
  SerializedVerifyWebauthnRegistrationResult,
} from '../../_lib/action-types';

interface Props {
  userEmail: string;
}

export function EnrollWebauthnClient({ userEmail }: Props) {
  const router = useRouter();
  const [generateState, generateFormAction] = useFormState<
    SerializedGenerateWebauthnRegistrationOptionsResult | undefined,
    FormData
  >(generateWebauthnRegistrationOptionsAction, undefined);

  const [verifyState, setVerifyState] = useState<
    SerializedVerifyWebauthnRegistrationResult | undefined
  >(undefined);
  const [browserError, setBrowserError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  async function onCreateCredentialThenVerify(deviceName: string, turnstileToken: string) {
    if (!generateState?.ok) return;
    setBrowserError(null);
    setWorking(true);
    try {
      const optionsJSON = generateState.optionsJSON as PublicKeyCredentialCreationOptionsJSON;
      const attestation = await startRegistration({ optionsJSON });

      const formData = new FormData();
      formData.set('cf-turnstile-response', turnstileToken);
      formData.set('attestation_response', JSON.stringify(attestation));
      formData.set('device_name', deviceName);

      const result = await verifyWebauthnRegistrationAction(undefined, formData);
      setVerifyState(result);
      if (result.ok) {
        // Small delay to let the user see the success state; then redirect.
        setTimeout(() => router.push('/account/security'), 1500);
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Could not complete the security-key prompt.';
      setBrowserError(msg);
    } finally {
      setWorking(false);
    }
  }

  if (verifyState?.ok) {
    return (
      <Stack gap={3}>
        <Heading level={3} size={5}>
          Security key enrolled
        </Heading>
        <Text>
          {verifyState.deviceName} is now active on your account. You&apos;ll be redirected to your
          security settings in a moment.
        </Text>
      </Stack>
    );
  }

  if (generateState?.ok) {
    return (
      <Step2VerifyForm
        userEmail={userEmail}
        onSubmit={onCreateCredentialThenVerify}
        errorMessage={
          (verifyState && !verifyState.ok ? verifyState.message : null) ?? browserError ?? null
        }
        working={working}
      />
    );
  }

  return (
    <Step1GenerateForm
      formAction={generateFormAction}
      errorMessage={generateState && !generateState.ok ? generateState.message : null}
      userEmail={userEmail}
    />
  );
}

// ---------------------------------------------------------------------------
// Step 1 — Turnstile + "Get started"
// ---------------------------------------------------------------------------

function Step1GenerateForm(props: {
  formAction: (formData: FormData) => void;
  errorMessage: string | null;
  userEmail: string;
}) {
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);

  return (
    <form action={props.formAction}>
      <Stack gap={4}>
        <Text>
          You&apos;ll use the security key on your computer or phone to prove you have it
          physically. Once enrolled you can sign in with a single tap instead of a code.
        </Text>
        <Text variant="muted">
          Enrolling as: <strong>{props.userEmail}</strong>
        </Text>
        <Turnstile onVerify={setTurnstileToken} action="webauthn_enroll" />
        {props.errorMessage && (
          <Text variant="small" className="text-destructive" role="alert">
            {props.errorMessage}
          </Text>
        )}
        <Button type="submit" disabled={!turnstileToken} variant="primary">
          Get started
        </Button>
      </Stack>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Step 2 — device name + browser prompt
// ---------------------------------------------------------------------------

function Step2VerifyForm(props: {
  userEmail: string;
  onSubmit: (deviceName: string, turnstileToken: string) => void;
  errorMessage: string | null;
  working: boolean;
}) {
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [deviceName, setDeviceName] = useState<string>('');

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!turnstileToken) return;
    if (!deviceName.trim()) return;
    props.onSubmit(deviceName.trim(), turnstileToken);
  }

  return (
    <form onSubmit={onSubmit}>
      <Stack gap={4}>
        <Text>
          Give this security key a name so you can find it later (e.g. &quot;YubiKey 5C NFC&quot;,
          &quot;Mac Touch ID&quot;).
        </Text>
        <input
          type="text"
          name="device_name"
          value={deviceName}
          onChange={(e) => setDeviceName(e.target.value)}
          placeholder="Security key name"
          maxLength={100}
          required
          className="rounded border px-3 py-2"
        />
        <Turnstile onVerify={setTurnstileToken} action="webauthn_enroll_verify" />
        {props.errorMessage && (
          <Text variant="small" className="text-destructive" role="alert">
            {props.errorMessage}
          </Text>
        )}
        <Button
          type="submit"
          disabled={!turnstileToken || !deviceName.trim() || props.working}
          variant="primary"
        >
          {props.working ? 'Waiting for security key…' : 'Tap your security key'}
        </Button>
      </Stack>
    </form>
  );
}
