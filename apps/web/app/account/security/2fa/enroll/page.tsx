/**
 * apps/web/app/account/security/2fa/enroll/page.tsx
 *
 * S98 — enrollment Server Component for the user-facing TOTP 2FA surface.
 * Renders the EnrollTwoFactorForm multi-step client component. requireSignedInUser
 * gate per S93 helper.
 */

import type { ReactNode } from 'react';
import { redirect } from 'next/navigation';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';
import { loadActiveUser2faSecretByUserId } from '@client/db';

import { EnrollTwoFactorForm } from './_components/enroll-two-factor-form';

export default async function EnrollTwoFactorPage() {
  const user = await requireSignedInUser('/account/security/2fa/enroll');

  // If the user is already enrolled, send them back to the security index
  // (where the disable / regenerate buttons live). Re-enrollment first
  // requires disabling.
  const existing = await loadActiveUser2faSecretByUserId(user.id);
  if (existing.status === 'active') {
    redirect('/account/security');
  }

  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Set up two-factor authentication
          </Heading>
          <Text variant="muted">
            Add a second sign-in step using an authenticator app (Google Authenticator, 1Password,
            Authy, Microsoft Authenticator, Aegis, etc.).
          </Text>
        </CardHeader>
        <CardContent>
          <EnrollTwoFactorForm userEmail={user.email} />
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
              Account security · Two-factor authentication
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
