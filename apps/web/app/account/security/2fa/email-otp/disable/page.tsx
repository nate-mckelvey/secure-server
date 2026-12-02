/**
 * apps/web/app/account/security/2fa/email-otp/disable/page.tsx
 *
 * S113 — request-phase Server Component for the disable-email-OTP email-
 * confirm flow. Clones the S98 /account/security/2fa/disable shape.
 * Renders the RequestDisableEmailOtpForm which calls the request action;
 * the request action emails a confirm link the user must click to reach
 * the /confirm sibling.
 */

import type { ReactNode } from 'react';
import { redirect } from 'next/navigation';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';
import { db, eq, users } from '@client/db';

import { RequestDisableEmailOtpForm } from './_components/request-disable-email-otp-form';

export default async function DisableEmailOtpRequestPage() {
  const user = await requireSignedInUser('/account/security/2fa/email-otp/disable');

  // Pre-condition: must have 2FA enabled at all. Send users without 2FA
  // back to the security index where they can enroll.
  const rows = await db
    .select({ twoFactorEnabledAt: users.twoFactorEnabledAt })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);
  if (!rows[0]?.twoFactorEnabledAt) {
    redirect('/account/security');
  }

  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Disable email-OTP two-factor authentication
          </Heading>
          <Text variant="muted">
            We&apos;ll email <strong>{user.email}</strong> a confirmation link. Click the link
            within 1 hour, then verify with a fresh email-OTP code or a recovery code to complete
            the disable.
          </Text>
        </CardHeader>
        <CardContent>
          <Stack gap={4}>
            <Text>
              When you confirm: your pending email-OTP codes are deleted, your unused recovery codes
              are deleted, your other sessions are signed out, and your two-factor authentication is
              turned off. The device that confirms stays signed in.
            </Text>
            <RequestDisableEmailOtpForm userEmail={user.email} />
            <Text variant="caption">
              Limited to 5 requests per 24 hours per account. Lost access to recovery codes AND your
              inbox? Contact <a href="mailto:support@example.com">support@example.com</a> — admin
              can force-disable as a last resort.
            </Text>
          </Stack>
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
