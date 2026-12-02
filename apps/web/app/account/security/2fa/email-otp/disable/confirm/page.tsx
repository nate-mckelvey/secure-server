/**
 * apps/web/app/account/security/2fa/email-otp/disable/confirm/page.tsx
 *
 * S113 — confirm-phase Server Component. Listed in middleware
 * PUBLIC_PREFIXES; the page gates itself (below) so sign-in returns the
 * user here with the token intact.
 *
 * The page reads the `token` query param + threads it through a hidden
 * form field. The form calls confirmDisableEmailOtpAction which redeems
 * the token + verifies a second factor + executes the disable cascade.
 *
 * Requires the owner's own signed-in, 2FA-verified session (the action
 * re-checks it): an emailed link alone must not weaken 2FA.
 */

import type { ReactNode } from 'react';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';

import { ConfirmDisableEmailOtpForm } from './_components/confirm-disable-email-otp-form';

interface PageProps {
  searchParams: Promise<{ token?: string }>;
}

export default async function DisableEmailOtpConfirmPage(props: PageProps) {
  const params = await props.searchParams;
  const token = typeof params.token === 'string' ? params.token : '';
  await requireSignedInUser(
    `/account/security/2fa/email-otp/disable/confirm?${new URLSearchParams({ token })}`
  );

  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Confirm: disable email-OTP two-factor authentication
          </Heading>
          <Text variant="muted">
            Email confirmation received. To complete the disable, verify with a fresh email-OTP code
            OR a recovery code. We require both email proof AND a working second factor.
          </Text>
        </CardHeader>
        <CardContent>
          {token ? (
            <ConfirmDisableEmailOtpForm token={token} />
          ) : (
            <Text>
              This page expects a confirmation token in the URL. Please use the link from the email
              we sent.
            </Text>
          )}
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
              Account security · Disable email-OTP
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
