/**
 * apps/web/app/account/security/2fa/disable/page.tsx
 *
 * S98 — request-phase Server Component for the disable-2FA email-confirm
 * flow. requireSignedInUser gate. Renders RequestDisableTwoFactorForm.
 */

import type { ReactNode } from 'react';
import { redirect } from 'next/navigation';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';
import { loadActiveUser2faSecretByUserId } from '@client/db';

import { RequestDisableTwoFactorForm } from './_components/request-disable-form';

export default async function DisableTwoFactorPage() {
  const user = await requireSignedInUser('/account/security/2fa/disable');

  const existing = await loadActiveUser2faSecretByUserId(user.id);
  if (existing.status !== 'active') {
    redirect('/account/security');
  }

  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Disable two-factor authentication
          </Heading>
          <Text variant="muted">
            For your safety, disabling 2FA requires clicking a confirmation link sent to your email.
          </Text>
        </CardHeader>
        <CardContent>
          <RequestDisableTwoFactorForm userEmail={user.email} />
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
              Account security · Disable 2FA
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
