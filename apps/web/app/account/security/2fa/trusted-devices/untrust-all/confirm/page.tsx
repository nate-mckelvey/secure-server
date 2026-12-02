/**
 * apps/web/app/account/security/2fa/trusted-devices/untrust-all/confirm/page.tsx
 *
 * S103 — GET-confirm preview page for the untrust-all (panic) flow. Token-
 * bearing; PUBLIC. Renders a "Confirm untrust ALL" button that POSTs to
 * confirmDisableAllTrustedDevicesAction.
 */

import type { ReactNode } from 'react';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { ConfirmDisableAllTrustedDevicesForm } from './_components/confirm-disable-all-trusted-devices-form';

interface Props {
  searchParams: Promise<{ token?: string }>;
}

export default async function ConfirmDisableAllTrustedDevicesPage({ searchParams }: Props) {
  const { token } = await searchParams;
  const hasToken = typeof token === 'string' && token.trim().length > 0;

  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Untrust ALL trusted devices
          </Heading>
        </CardHeader>
        <CardContent>
          {!hasToken ? (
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
                <strong>This will remove every trusted device on your account.</strong> You&apos;ll
                be asked for 2FA on every next sign-in. All your OTHER sessions are signed out (the
                device you confirm from stays signed in).
              </Text>
              <ConfirmDisableAllTrustedDevicesForm token={token} />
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
              Untrust ALL trusted devices
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
