/**
 * apps/web/app/account/security/2fa/webauthn/disable/[credentialId]/confirm/page.tsx
 *
 * S103 retrofit — GET-confirm preview page for the per-credential webauthn
 * disable email-confirm flow. Token-bearing; PUBLIC. Closes
 * carry-OUT-S102-secondary PERMANENTLY.
 *
 * Requires the owner's own signed-in, 2FA-verified session (the action
 * re-checks it): an emailed link alone must not weaken 2FA.
 */

import type { ReactNode } from 'react';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';

import { ConfirmDisableWebauthnCredentialForm } from './_components/confirm-disable-webauthn-credential-form';

interface Props {
  params: Promise<{ credentialId: string }>;
  searchParams: Promise<{ token?: string }>;
}

export default async function ConfirmDisableWebauthnCredentialPage({
  params,
  searchParams,
}: Props) {
  const { credentialId } = await params;
  const { token } = await searchParams;
  await requireSignedInUser(
    `/account/security/2fa/webauthn/disable/${encodeURIComponent(credentialId)}/confirm?${new URLSearchParams({ token: token ?? '' })}`
  );
  const hasToken = typeof token === 'string' && token.trim().length > 0;
  const hasCredentialId = typeof credentialId === 'string' && credentialId.trim().length > 0;

  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Remove security key
          </Heading>
        </CardHeader>
        <CardContent>
          {!hasToken || !hasCredentialId ? (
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
                Confirming below removes this security key from your account. Other security keys
                are unaffected.
              </Text>
              <ConfirmDisableWebauthnCredentialForm token={token} credentialId={credentialId} />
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
              Remove security key confirmation
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
