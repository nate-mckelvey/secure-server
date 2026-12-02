/**
 * apps/web/app/account/security/2fa/webauthn/enroll/page.tsx
 *
 * S102 — Server Component for the user-facing WebAuthn enrollment surface.
 * Renders the EnrollWebauthnClient multi-step client component.
 * requireSignedInUser gate per S93 helper.
 */

import type { ReactNode } from 'react';
import { redirect } from 'next/navigation';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';
import { countActiveWebauthnCredentialsByUserId } from '@client/db';
import { MAX_ACTIVE_WEBAUTHN_CREDENTIALS_PER_USER } from '@client/shared';

import { EnrollWebauthnClient } from './_components/enroll-webauthn-client';

export default async function EnrollWebauthnPage() {
  const user = await requireSignedInUser('/account/security/2fa/webauthn/enroll');

  const count = await countActiveWebauthnCredentialsByUserId(user.id);
  if (count >= MAX_ACTIVE_WEBAUTHN_CREDENTIALS_PER_USER) {
    // User has reached the cap; bounce back to /account/security where they
    // can remove an existing credential first.
    redirect('/account/security?webauthn=at_cap');
  }

  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Add a security key
          </Heading>
          <Text variant="muted">
            Enroll a hardware security key (YubiKey, Titan, etc.) or a built-in passkey (Touch ID /
            Windows Hello / iCloud Keychain) as a second factor.
          </Text>
        </CardHeader>
        <CardContent>
          <EnrollWebauthnClient userEmail={user.email} />
        </CardContent>
      </Card>
    </PageShell>
  );
}

function PageShell({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-screen flex items-center justify-center bg-muted/40 px-4 py-12">
      <Container width="md">
        <Stack gap={6} align="stretch">
          <Stack gap={2} align="center">
            <Heading level={1} size={2} className="tracking-tight">
              Client Portal
            </Heading>
            <Text variant="muted" className="text-center">
              Account security · Add a security key
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
