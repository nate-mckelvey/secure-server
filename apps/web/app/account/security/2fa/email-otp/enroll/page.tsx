/**
 * apps/web/app/account/security/2fa/email-otp/enroll/page.tsx
 *
 * S113 — enrollment Server Component for the user-facing email-OTP 2FA
 * surface. FIFTH user-facing UX surface in the 2FA enrollment class —
 * FUNCTIONAL closure of the rule-of-five started at S98 (TOTP) + S102
 * (WebAuthn) + S103 (Trusted-device) + S105 (Push) + S112 (server-side
 * email-OTP) + S113 (email-OTP UI).
 *
 * Renders the EnrollEmailOtpForm two-state client component. requireSignedIn-
 * User gate per S93 helper.
 *
 * Single-mechanism precondition: if the user has any 2FA mechanism active
 * (twoFactorEnabledAt IS NOT NULL), we redirect to /account/security where
 * the regenerate-codes / disable buttons live. Re-enrollment first requires
 * disabling. Mirrors the TOTP enroll page (S98).
 */

import type { ReactNode } from 'react';
import { redirect } from 'next/navigation';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';
import { db, eq, users } from '@client/db';

import { EnrollEmailOtpForm } from './_components/enroll-email-otp-form';

export default async function EnrollEmailOtpPage() {
  const user = await requireSignedInUser('/account/security/2fa/email-otp/enroll');

  // Email-OTP shares users.twoFactorEnabledAt as the global "2FA enrolled"
  // marker (no per-mechanism enrollment column). If ANY mechanism is active,
  // route the user to /account/security where they can disable + re-enroll.
  const rows = await db
    .select({ twoFactorEnabledAt: users.twoFactorEnabledAt })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);
  if (rows[0]?.twoFactorEnabledAt) {
    redirect('/account/security');
  }

  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Set up email-OTP two-factor authentication
          </Heading>
          <Text variant="muted">
            We&apos;ll email a 6-digit code to <strong>{user.email}</strong> when you sign in.
            Email-OTP is a fallback when you don&apos;t have access to an authenticator app or
            security key.
          </Text>
        </CardHeader>
        <CardContent>
          <EnrollEmailOtpForm userEmail={user.email} />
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
