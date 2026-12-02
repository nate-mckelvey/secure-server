/**
 * apps/web/app/account/security/2fa/trusted-devices/[deviceId]/confirm/page.tsx
 *
 * S103 — GET-confirm preview page for the per-device untrust flow. Token-
 * bearing; PUBLIC (no auth gate — the token is the gate). Email-client-
 * prefetch defense per S95 codification: GET reads + previews; POST-redeem
 * happens only on user-click.
 *
 * The page reads `?token=` + the URL's `[deviceId]` param, and renders a
 * "Confirm untrust" button that POSTs to confirmDisableTrustedDeviceAction.
 */

import type { ReactNode } from 'react';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { ConfirmDisableTrustedDeviceForm } from './_components/confirm-disable-trusted-device-form';

interface Props {
  params: Promise<{ deviceId: string }>;
  searchParams: Promise<{ token?: string }>;
}

export default async function ConfirmDisableTrustedDevicePage({ params, searchParams }: Props) {
  const { deviceId } = await params;
  const { token } = await searchParams;
  const deviceIdNum = Number(deviceId);
  const hasToken = typeof token === 'string' && token.trim().length > 0;
  const hasDeviceId = Number.isFinite(deviceIdNum) && deviceIdNum > 0;

  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Untrust this device
          </Heading>
        </CardHeader>
        <CardContent>
          {!hasToken || !hasDeviceId ? (
            <Stack gap={3}>
              <Text>
                The confirmation link is missing or malformed. Try clicking the link in your email
                again, or request a new one from your account security page.
              </Text>
              <a
                href="/account/security"
                className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground self-start"
              >
                Back to account security
              </a>
            </Stack>
          ) : (
            <Stack gap={4}>
              <Text>
                Confirming below removes the trusted-device cookie on the selected device. Sign-in
                from that device will require 2FA again. Other trusted devices are unaffected.
              </Text>
              <ConfirmDisableTrustedDeviceForm token={token} deviceId={deviceIdNum} />
            </Stack>
          )}
        </CardContent>
      </Card>
    </PageShell>
  );
}

function PageShell({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-screen flex items-center justify-center bg-muted/40 px-4 py-12">
      <Container width="sm">
        <Stack gap={6} align="stretch">
          <Stack gap={2} align="center">
            <Heading level={1} size={2} className="tracking-tight">
              Client Portal
            </Heading>
            <Text variant="muted" className="text-center">
              Untrust device confirmation
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
