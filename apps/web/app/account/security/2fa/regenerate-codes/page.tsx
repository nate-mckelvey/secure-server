/**
 * apps/web/app/account/security/2fa/regenerate-codes/page.tsx
 *
 * S98 — request-phase Server Component for the regenerate-recovery-codes
 * email-confirm flow.
 */

import type { ReactNode } from 'react';
import { redirect } from 'next/navigation';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';
import { loadActiveUser2faSecretByUserId } from '@client/db';

import { RequestRegenerateForm } from './_components/request-regenerate-form';

export default async function RegenerateCodesPage() {
  const user = await requireSignedInUser('/account/security/2fa/regenerate-codes');
  const existing = await loadActiveUser2faSecretByUserId(user.id);
  if (existing.status !== 'active') {
    redirect('/account/security');
  }

  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Regenerate recovery codes
          </Heading>
          <Text variant="muted">
            We&apos;ll email a confirmation link. Click it within 1 hour to invalidate your unused
            recovery codes + generate a fresh batch of 10.
          </Text>
        </CardHeader>
        <CardContent>
          <RequestRegenerateForm userEmail={user.email} />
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
              Account security · Regenerate recovery codes
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
