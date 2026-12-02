/**
 * apps/web/app/account/security/2fa/push/enroll/_components/enroll-push-client.tsx
 *
 * S105 — Multi-step client component for the push enrollment flow:
 *   Step 0: Feature detection (serviceWorker + PushManager + Notification API)
 *           → Q3 sign-off: hide entry-point on unsupported browsers + show
 *           explanatory text with TOTP/WebAuthn/Trusted-device fallbacks.
 *   Step 1: Turnstile + "Enable push notifications" CTA
 *   Step 2: Notification.requestPermission() → if 'granted' proceed; if
 *           'denied' or 'default', show explanatory CTA for re-grant.
 *   Step 3: navigator.serviceWorker.register('/sw-push.js', { scope })
 *   Step 4: registration.pushManager.subscribe({ userVisibleOnly: true,
 *           applicationServerKey: NEXT_PUBLIC_VAPID_PUBLIC_KEY })
 *   Step 5: device-name input (auto-derived from UA as default)
 *   Step 6: POST to enrollPushSubscriptionAction → success
 *
 * Codified SW_SCOPE_NARROWING FOOTGUN — SW is registered at scope
 * '/account/security/2fa/push/' (the enroll page itself); the same SW also
 * handles push events for /auth/2fa sign-in challenges because browsers
 * dispatch push events to the SW regardless of which page is open.
 *
 * Codified SERVICE_WORKER_REGISTRATION_ORDER FOOTGUN — SW register MUST
 * happen BEFORE requestPermission() in Chromium (reverse order silently
 * fails).
 */

'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';

import { Button, Heading, Stack, Text } from '@client/ui';

import { Turnstile } from '@/components/Turnstile';

import {
  checkPushTestStatusAction,
  enrollPushSubscriptionAction,
  generatePushTestChallengeAction,
} from '../../actions';
import type {
  SerializedEnrollPushSubscriptionResult,
  SerializedGeneratePushTestChallengeResult,
} from '../../_lib/action-types';

/** 5 min @ 2s poll = 150 iterations. Matches the test-challenge cookie TTL. */
const TEST_POLL_INTERVAL_MS = 2000;
const TEST_POLL_MAX_ITERATIONS = 150;

type TestState =
  | { phase: 'idle' }
  | { phase: 'sending'; subscriptionId: number }
  | { phase: 'waiting'; subscriptionId: number; matchNumber: number }
  | { phase: 'confirmed'; subscriptionId: number }
  | { phase: 'timeout'; subscriptionId: number }
  | { phase: 'send_failed'; subscriptionId: number; message: string };

interface Props {
  userEmail: string;
  vapidPublicKey: string;
  existingCount: number;
  maxAllowed: number;
}

type SupportStatus = 'pending' | 'supported' | 'unsupported';
type PermissionState = 'default' | 'granted' | 'denied' | 'unknown';

export function EnrollPushClient({ userEmail, vapidPublicKey, existingCount, maxAllowed }: Props) {
  const [support, setSupport] = useState<SupportStatus>('pending');
  const [permission, setPermission] = useState<PermissionState>('unknown');
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deviceName, setDeviceName] = useState<string>('');
  const [finalResult, setFinalResult] = useState<SerializedEnrollPushSubscriptionResult | null>(
    null
  );
  const [testState, setTestState] = useState<TestState>({ phase: 'idle' });
  const pollAbortRef = useRef<{ cancelled: boolean } | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const hasSW = 'serviceWorker' in navigator;
    const hasPushManager = 'PushManager' in window;
    const hasNotif = 'Notification' in window;
    if (!hasSW || !hasPushManager || !hasNotif) {
      setSupport('unsupported');
      return;
    }
    setSupport('supported');
    if (typeof Notification !== 'undefined') {
      setPermission(Notification.permission);
    }
    // Auto-derive device name default from UA.
    setDeviceName(autoDeriveDeviceName(navigator.userAgent));
  }, []);

  if (support === 'pending') {
    return <Text variant="muted">Checking browser support…</Text>;
  }

  if (support === 'unsupported') {
    return (
      <Stack gap={3}>
        <Text>
          Push notifications aren&apos;t available on this browser. You can still set up 2FA via:
        </Text>
        <Stack gap={1}>
          <Text>
            • <strong>Authenticator app (TOTP)</strong> — works everywhere; 6-digit code
          </Text>
          <Text>
            • <strong>Security key (WebAuthn)</strong> — hardware keys + Touch ID / Windows Hello
          </Text>
          <Text>
            • <strong>Trusted device</strong> — skip 2FA for 30 days on a known device
          </Text>
        </Stack>
        <a
          href="/account/security"
          className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground self-start"
        >
          Back to account security
        </a>
      </Stack>
    );
  }

  if (!vapidPublicKey) {
    return (
      <Stack gap={3}>
        <Text>
          Push notifications are not configured on this deployment. Please contact{' '}
          <a href="mailto:support@example.com">support@example.com</a> or use another 2FA method.
        </Text>
        <a
          href="/account/security"
          className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground self-start"
        >
          Back to account security
        </a>
      </Stack>
    );
  }

  if (finalResult?.ok) {
    if (testState.phase === 'confirmed') {
      return (
        <Stack gap={3}>
          <Heading level={3} size={5}>
            Push notifications confirmed
          </Heading>
          <Text>
            &quot;{finalResult.deviceName}&quot; is enrolled and the test notification arrived
            successfully. Next sign-in will send a number-matching push to your devices.
          </Text>
          <a
            href="/account/security"
            className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground self-start"
          >
            Back to account security
          </a>
        </Stack>
      );
    }

    if (testState.phase === 'waiting') {
      return (
        <Stack gap={3}>
          <Heading level={3} size={5}>
            Tap to confirm
          </Heading>
          <Text>
            We sent a test notification to &quot;{finalResult.deviceName}&quot;. On that device, tap
            the number that matches the one below to confirm push setup is working.
          </Text>
          <div className="rounded-md border border-input bg-card px-6 py-4 text-center">
            <Text variant="caption">Tap this number on your phone:</Text>
            <div className="text-5xl font-bold tracking-widest" aria-live="polite">
              {testState.matchNumber}
            </div>
          </div>
          <Text variant="caption">
            Waiting for tap… this expires in 5 minutes. If the notification doesn&apos;t arrive,
            check the device&apos;s notification settings + try again from /account/security.
          </Text>
        </Stack>
      );
    }

    if (testState.phase === 'timeout' || testState.phase === 'send_failed') {
      return (
        <Stack gap={3}>
          <Heading level={3} size={5}>
            Push notifications enrolled (untested)
          </Heading>
          <Text>
            &quot;{finalResult.deviceName}&quot; is enrolled but we couldn&apos;t confirm the test
            notification.{' '}
            {testState.phase === 'send_failed'
              ? testState.message
              : 'The test notification did not arrive within 5 minutes.'}
          </Text>
          <Text variant="caption">
            Push 2FA is still enrolled on this device — your next sign-in will try it. If sign-in
            fails, use TOTP, a security key, or a trusted device instead. You can also remove this
            device from /account/security and try again on a different network.
          </Text>
          <a
            href="/account/security"
            className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground self-start"
          >
            Back to account security
          </a>
        </Stack>
      );
    }

    if (testState.phase === 'sending') {
      return <Text>Sending test notification…</Text>;
    }

    return (
      <Stack gap={3}>
        <Heading level={3} size={5}>
          Push notifications enrolled
        </Heading>
        <Text>
          &quot;{finalResult.deviceName}&quot; is now active on your account. Next sign-in will send
          a number-matching push to your devices.
        </Text>
        <a
          href="/account/security"
          className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground self-start"
        >
          Back to account security
        </a>
      </Stack>
    );
  }

  async function onEnable(e: FormEvent) {
    e.preventDefault();
    if (!turnstileToken) return;
    if (!deviceName.trim()) return;
    setWorking(true);
    setError(null);
    try {
      // SERVICE_WORKER_REGISTRATION_ORDER FOOTGUN — register SW BEFORE
      // requestPermission() in Chromium.
      const registration = await navigator.serviceWorker.register('/sw-push.js', {
        scope: '/account/security/2fa/push/',
      });

      // Permission prompt (idempotent — re-asking when already 'denied'
      // is a no-op in some browsers, but harmless).
      const perm = await Notification.requestPermission();
      setPermission(perm);
      if (perm !== 'granted') {
        setError(
          'Push notifications need permission. Tap the lock icon in your browser address bar and allow notifications, then try again.'
        );
        setWorking(false);
        return;
      }

      // Subscribe to the push provider with the VAPID public key.
      // TS 5.9 narrows BufferSource's ArrayBufferView generic to require
      // ArrayBuffer specifically (not ArrayBufferLike or
      // ArrayBuffer | SharedArrayBuffer). Materialize via an explicit
      // ArrayBuffer to get a Uint8Array<ArrayBuffer> shape.
      const raw = urlBase64ToUint8Array(vapidPublicKey);
      const ab = new ArrayBuffer(raw.byteLength);
      const applicationServerKey = new Uint8Array(ab);
      applicationServerKey.set(raw);
      const sub = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });

      // POST the subscription to the Server Action.
      const formData = new FormData();
      formData.set('cf-turnstile-response', turnstileToken);
      const subJson = sub.toJSON();
      formData.set('endpoint', sub.endpoint);
      const p256dh = subJson.keys?.p256dh;
      const auth = subJson.keys?.auth;
      if (!p256dh || !auth) {
        setError('Browser returned an incomplete push subscription. Please try again.');
        setWorking(false);
        return;
      }
      formData.set('p256dh', p256dh);
      formData.set('auth', auth);
      formData.set('device_name', deviceName.trim());
      formData.set('user_agent', navigator.userAgent);

      const result = await enrollPushSubscriptionAction(undefined, formData);
      setFinalResult(result);
      if (!result.ok) {
        setError(result.message);
        setWorking(false);
        return;
      }

      // Enrollment succeeded — fire the test-push round-trip.
      setWorking(false);
      void runTestPushFlow(result.subscriptionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not enroll push notifications.');
      setWorking(false);
    }
  }

  async function runTestPushFlow(subscriptionId: number) {
    setTestState({ phase: 'sending', subscriptionId });

    const sendForm = new FormData();
    sendForm.set('subscription_id', String(subscriptionId));
    let challengeResult: SerializedGeneratePushTestChallengeResult;
    try {
      challengeResult = await generatePushTestChallengeAction(undefined, sendForm);
    } catch (err) {
      setTestState({
        phase: 'send_failed',
        subscriptionId,
        message: err instanceof Error ? err.message : 'Could not send the test notification.',
      });
      return;
    }
    if (!challengeResult.ok) {
      setTestState({
        phase: 'send_failed',
        subscriptionId,
        message: challengeResult.message,
      });
      return;
    }

    setTestState({
      phase: 'waiting',
      subscriptionId,
      matchNumber: challengeResult.matchNumber,
    });

    // Poll status until confirmed OR timeout.
    const handle = { cancelled: false };
    if (pollAbortRef.current) pollAbortRef.current.cancelled = true;
    pollAbortRef.current = handle;

    for (let i = 0; i < TEST_POLL_MAX_ITERATIONS; i++) {
      if (handle.cancelled) return;
      await new Promise((resolve) => setTimeout(resolve, TEST_POLL_INTERVAL_MS));
      if (handle.cancelled) return;

      const statusForm = new FormData();
      statusForm.set('subscription_id', String(subscriptionId));
      const statusResult = await checkPushTestStatusAction(undefined, statusForm);
      if (!statusResult.ok) continue;
      if (statusResult.kind === 'confirmed') {
        setTestState({ phase: 'confirmed', subscriptionId });
        return;
      }
      if (statusResult.kind === 'subscription_not_found') {
        setTestState({
          phase: 'send_failed',
          subscriptionId,
          message: 'Subscription was removed before the test could complete.',
        });
        return;
      }
    }

    if (!handle.cancelled) {
      setTestState({ phase: 'timeout', subscriptionId });
    }
  }

  useEffect(() => {
    return () => {
      if (pollAbortRef.current) pollAbortRef.current.cancelled = true;
    };
  }, []);

  return (
    <form onSubmit={onEnable}>
      <Stack gap={4}>
        <Text>
          Enrolling as: <strong>{userEmail}</strong>
        </Text>
        <Text variant="caption">
          You currently have {existingCount}/{maxAllowed} active push subscriptions.
        </Text>

        {permission === 'denied' && (
          <Text className="text-destructive" role="alert">
            Notifications are blocked for this site. Click the lock icon in the browser address bar
            and allow notifications to continue.
          </Text>
        )}

        <Stack gap={2}>
          <label htmlFor="device-name">
            <Text>Name this device:</Text>
          </label>
          <input
            id="device-name"
            type="text"
            name="device_name"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            placeholder="e.g. Chrome on MacBook Pro"
            maxLength={100}
            required
            className="rounded border px-3 py-2"
          />
        </Stack>

        <Turnstile onVerify={setTurnstileToken} action="push_enroll" />

        {error && (
          <Text className="text-destructive" role="alert">
            {error}
          </Text>
        )}

        <Button
          type="submit"
          disabled={!turnstileToken || !deviceName.trim() || working || permission === 'denied'}
          variant="primary"
        >
          {working ? 'Enrolling…' : 'Enable push notifications'}
        </Button>
      </Stack>
    </form>
  );
}

function autoDeriveDeviceName(ua: string): string {
  const isMac = /Macintosh/i.test(ua);
  const isWindows = /Windows/i.test(ua);
  const isLinux = /Linux/i.test(ua) && !/Android/i.test(ua);
  const isAndroid = /Android/i.test(ua);
  const isIos = /iPhone|iPad/i.test(ua);
  const isChrome = /Chrome\//i.test(ua) && !/Edg\//i.test(ua);
  const isFirefox = /Firefox\//i.test(ua);
  const isSafari = /Safari\//i.test(ua) && !/Chrome\//i.test(ua);
  const isEdge = /Edg\//i.test(ua);

  const browser = isChrome
    ? 'Chrome'
    : isFirefox
      ? 'Firefox'
      : isEdge
        ? 'Edge'
        : isSafari
          ? 'Safari'
          : 'browser';
  const os = isMac
    ? 'macOS'
    : isWindows
      ? 'Windows'
      : isLinux
        ? 'Linux'
        : isAndroid
          ? 'Android'
          : isIos
            ? 'iOS'
            : 'unknown';
  return `${browser} on ${os}`;
}

/**
 * Convert a base64url-encoded VAPID public key into the Uint8Array shape
 * expected by pushManager.subscribe({ applicationServerKey }).
 */
function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
