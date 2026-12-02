/**
 * apps/web/app/account/security/2fa/regenerate-codes/confirm/page.tsx
 *
 * S98 — public confirm page for regenerate-recovery-codes flow.
 * Pre-validates the token + renders the confirm form.
 *
 * Requires the owner's own signed-in, 2FA-verified session (the action
 * re-checks it): an emailed link alone must not weaken 2FA.
 */

import type { ReactNode } from 'react';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';

import {
  TwoFactorConfirmTokenExpiredError,
  TwoFactorConfirmTokenNotFoundError,
  TwoFactorMissingConfirmTokenError,
} from '../../_lib/action-types';
import { hashAccountSecurityToken } from '@client/shared';
import { lookupAccountSecurityTokenStatusByHash } from '@client/db';

import { ConfirmRegenerateForm } from './_components/confirm-regenerate-form';

interface PageProps {
  searchParams: Promise<{ token?: string }>;
}

export default async function ConfirmRegeneratePage(props: PageProps) {
  const params = await props.searchParams;
  const tokenRaw = typeof params.token === 'string' ? params.token.trim() : '';
  await requireSignedInUser(
    `/account/security/2fa/regenerate-codes/confirm?${new URLSearchParams({ token: tokenRaw })}`
  );

  if (!tokenRaw) {
    return (
      <ErrorShell
        title="Missing confirmation token"
        message={new TwoFactorMissingConfirmTokenError().message}
      />
    );
  }

  const hash = hashAccountSecurityToken(tokenRaw);
  const status = await lookupAccountSecurityTokenStatusByHash({ hash, now: new Date() });

  if (status.status === 'not_found' || status.token.kind !== 'two_factor_regenerate_codes') {
    return (
      <ErrorShell
        title="Link not found"
        message={new TwoFactorConfirmTokenNotFoundError().message}
      />
    );
  }

  if (status.status === 'expired') {
    return (
      <ErrorShell
        title="Link expired"
        message={new TwoFactorConfirmTokenExpiredError(status.token.expiresAt).message}
      />
    );
  }

  if (status.status === 'already_redeemed') {
    return (
      <PageShell>
        <Card>
          <CardHeader>
            <Heading level={2} size={4}>
              Already regenerated
            </Heading>
          </CardHeader>
          <CardContent>
            <Text>
              You completed this earlier — the new recovery codes were already shown. They&apos;re
              not displayed again here. If you didn&apos;t save them, request another regenerate
              from <a href="/account/security">your security settings</a>.
            </Text>
          </CardContent>
        </Card>
      </PageShell>
    );
  }

  return (
    <PageShell>
      <ConfirmRegenerateForm token={tokenRaw} />
    </PageShell>
  );
}

function ErrorShell({ title, message }: { title: string; message: string }) {
  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            {title}
          </Heading>
        </CardHeader>
        <CardContent>
          <Text>{message}</Text>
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
              Account security · Regenerate recovery codes
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
