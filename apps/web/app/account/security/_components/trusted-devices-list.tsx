/**
 * apps/web/app/account/security/_components/trusted-devices-list.tsx
 *
 * S103 — Client component for the "Trusted devices" card on
 * /account/security. Renders the list of active trusted-device rows + a
 * per-row remove form (POSTs to requestDisableTrustedDeviceAction) and an
 * untrust-ALL panic-button form (POSTs to requestDisableAllTrustedDevicesAction).
 *
 * The two request actions mint email-confirm tokens; the actual untrust
 * happens on the confirm pages under /account/security/2fa/trusted-devices/.
 */

'use client';

import { useState } from 'react';
import Script from 'next/script';

import { Button, Stack, Text } from '@client/ui';

import { requestDisableTrustedDeviceAction } from '../2fa/trusted-devices/[deviceId]/actions';
import { requestDisableAllTrustedDevicesAction } from '../2fa/trusted-devices/untrust-all/actions';
import type { SerializedRequestDisableTrustedDeviceResult } from '../2fa/trusted-devices/_lib/action-types';

export interface TrustedDeviceListRow {
  id: number;
  deviceName: string;
  userAgentLabel: string;
  truncatedIp: string | null;
  trustedAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
}

interface Props {
  devices: TrustedDeviceListRow[];
  turnstileSiteKey: string;
}

export function TrustedDevicesList({ devices, turnstileSiteKey }: Props) {
  return (
    <Stack gap={4}>
      <Script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer />
      {devices.length === 0 ? (
        <Text>You have no active trusted devices on this account.</Text>
      ) : (
        <Stack gap={3}>
          {devices.map((device) => (
            <TrustedDeviceRow key={device.id} device={device} turnstileSiteKey={turnstileSiteKey} />
          ))}
          <UntrustAllForm turnstileSiteKey={turnstileSiteKey} />
        </Stack>
      )}
    </Stack>
  );
}

function TrustedDeviceRow({
  device,
  turnstileSiteKey,
}: {
  device: TrustedDeviceListRow;
  turnstileSiteKey: string;
}) {
  const [result, setResult] = useState<SerializedRequestDisableTrustedDeviceResult | null>(null);

  async function onSubmit(formData: FormData) {
    formData.set('device_id', String(device.id));
    const r = await requestDisableTrustedDeviceAction(undefined, formData);
    setResult(r);
  }

  return (
    <div className="rounded-md border border-input bg-card p-4">
      <Stack gap={2}>
        <Stack direction="row" gap={2} justify="between" align="center">
          <Stack gap={1}>
            <Text>
              <strong>{device.deviceName}</strong>
              {device.deviceName !== device.userAgentLabel ? ` — ${device.userAgentLabel}` : ''}
            </Text>
            <Text variant="caption">
              Trusted {formatIso(device.trustedAt)}
              {device.truncatedIp ? ` from ${device.truncatedIp}` : ''} · Expires{' '}
              {formatIso(device.expiresAt)}
              {device.lastUsedAt ? ` · Last used ${formatIso(device.lastUsedAt)}` : ''}
            </Text>
          </Stack>
          <form action={onSubmit}>
            <div
              className="cf-turnstile"
              data-sitekey={turnstileSiteKey}
              data-action={`trusted_device_untrust_request`}
            />
            <Button type="submit" variant="secondary" size="sm">
              Remove
            </Button>
          </form>
        </Stack>
        {result && !result.ok ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          >
            {result.message}
          </div>
        ) : null}
        {result && result.ok ? (
          <Text variant="caption">
            We&apos;ve emailed you a confirmation link. Click it within 1 hour to complete the
            untrust.
          </Text>
        ) : null}
      </Stack>
    </div>
  );
}

function UntrustAllForm({ turnstileSiteKey }: { turnstileSiteKey: string }) {
  const [result, setResult] = useState<SerializedRequestDisableTrustedDeviceResult | null>(null);

  async function onSubmit(formData: FormData) {
    const r = await requestDisableAllTrustedDevicesAction(undefined, formData);
    setResult(r);
  }

  return (
    <div className="rounded-md border border-destructive/30 bg-destructive/5 p-4">
      <Stack gap={2}>
        <Text>
          <strong>Untrust all devices (panic button)</strong>
        </Text>
        <Text variant="caption">
          Removes every trusted device on your account. You&apos;ll be asked for 2FA on every next
          sign-in. All your OTHER sessions are signed out.
        </Text>
        <form action={onSubmit}>
          <Stack gap={2}>
            <div
              className="cf-turnstile"
              data-sitekey={turnstileSiteKey}
              data-action={`trusted_device_untrust_all_request`}
            />
            <Button type="submit" variant="primary" size="sm">
              Untrust all trusted devices
            </Button>
          </Stack>
        </form>
        {result && !result.ok ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
          >
            {result.message}
          </div>
        ) : null}
        {result && result.ok ? (
          <Text variant="caption">
            We&apos;ve emailed you a confirmation link. Click it within 1 hour to complete the
            untrust-all.
          </Text>
        ) : null}
      </Stack>
    </div>
  );
}

function formatIso(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}
