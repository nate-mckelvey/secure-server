/**
 * apps/web/app/auth/reset-password/page.tsx
 *
 * S256 Path PE-3 — public token-bearing reset page (scope v2 D3v2).
 * Server component under the /auth PUBLIC_PREFIXES umbrella (middleware
 * untouched).
 *
 * DORMANCY: same CREDENTIALS_LOGIN_ENABLED gate as the rest of the
 * credentials family — flag off ⇒ notFound() (404).
 *
 * GET is READ-ONLY (S95 email-client-prefetch defense): the loader only
 * checks token status; the redeem happens in the POST Server Action when
 * the user submits the new password.
 *
 * UNIFORM FAILURE: missing, invalid, expired, already-used, and
 * wrong-kind tokens all render the ONE invalid-link card (the loader
 * collapses them) — no token-state probing.
 */

import type { ReactNode } from 'react';

import { notFound } from 'next/navigation';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { isCredentialsLoginEnabled } from '@/lib/credentials-auth/credentials-login-flag';
import { loadCredentialsPasswordResetTokenStatus } from '@/lib/credentials-password-reset-token-loader';

import { ResetPasswordForm } from './_components/reset-password-form';

type SearchParams = Promise<{ token?: string }>;

export default async function ResetPasswordPage({ searchParams }: { searchParams: SearchParams }) {
  if (!isCredentialsLoginEnabled()) {
    notFound();
  }

  const { token } = await searchParams;
  const trimmed = typeof token === 'string' ? token.trim() : '';

  if (trimmed.length === 0) {
    return <PageShell>{renderInvalidLink()}</PageShell>;
  }

  const status = await loadCredentialsPasswordResetTokenStatus({
    plaintext: trimmed,
    now: new Date(),
  });

  if (status.status === 'valid') {
    return (
      <PageShell>
        <ResetPasswordForm token={trimmed} />
      </PageShell>
    );
  }

  return <PageShell>{renderInvalidLink()}</PageShell>;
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
              Set a new password
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}

function renderInvalidLink() {
  return (
    <Card>
      <CardHeader>
        <Heading level={2} size={4}>
          This link is invalid
        </Heading>
      </CardHeader>
      <CardContent>
        <Stack gap={3}>
          <Text>
            This password-reset link is invalid, has expired, or has already been used. Reset links
            are valid for one hour.
          </Text>
          <Text>
            <a href="/auth/forgot-password">Request a new reset link →</a>
          </Text>
        </Stack>
      </CardContent>
    </Card>
  );
}
