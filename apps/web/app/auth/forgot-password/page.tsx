/**
 * apps/web/app/auth/forgot-password/page.tsx
 *
 * S256 Path PE-3 — public forgot-password request page (scope v2 D3v2).
 * Server component under the /auth PUBLIC_PREFIXES umbrella (middleware
 * untouched — '/auth' has covered all subpaths since S98).
 *
 * DORMANCY: gated behind the SAME CREDENTIALS_LOGIN_ENABLED flag as the
 * PE-2 Credentials provider — flag off (prod at ship time) ⇒ notFound()
 * (404), the form never renders, and the Server Action independently
 * refuses. No second flag.
 */

import { notFound } from 'next/navigation';

import { Container, Heading, Stack, Text } from '@client/ui';

import { isCredentialsLoginEnabled } from '@/lib/credentials-auth/credentials-login-flag';

import { ForgotPasswordForm } from './_components/forgot-password-form';

export default async function ForgotPasswordPage() {
  if (!isCredentialsLoginEnabled()) {
    notFound();
  }

  return (
    <main className="min-h-screen flex items-center justify-center bg-muted/40 px-4 py-12">
      <Container width="sm">
        <Stack gap={6} align="stretch">
          <Stack gap={2} align="center">
            <Heading level={1} size={2} className="tracking-tight">
              Client Portal
            </Heading>
            <Text variant="muted" className="text-center">
              Reset your password
            </Text>
          </Stack>
          <ForgotPasswordForm />
        </Stack>
      </Container>
    </main>
  );
}
