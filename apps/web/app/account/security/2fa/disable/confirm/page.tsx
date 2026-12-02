/**
 * apps/web/app/account/security/2fa/disable/confirm/page.tsx
 *
 * S98 — public confirm page for the disable-2FA email-confirm flow.
 * Clones the S97 /account/security/confirm pattern verbatim — read-only
 * loader pre-renders status; POST form invokes confirmDisableTwoFactorAction.
 *
 * Requires the owner's own signed-in, 2FA-verified session (the action
 * re-checks it): an emailed link alone must not weaken 2FA.
 */

import type { ReactNode } from 'react';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';

import {
  TwoFactorMissingConfirmTokenError,
  TwoFactorConfirmTokenExpiredError,
  TwoFactorConfirmTokenNotFoundError,
} from '../../_lib/action-types';
import { hashAccountSecurityToken } from '@client/shared';
import {
  countUnusedRecoveryCodesByUserId,
  lookupAccountSecurityTokenStatusByHash,
} from '@client/db';

import { ConfirmDisableTwoFactorForm } from './_components/confirm-disable-form';

interface PageProps {
  searchParams: Promise<{ token?: string }>;
}

export default async function ConfirmDisableTwoFactorPage(props: PageProps) {
  const params = await props.searchParams;
  const tokenRaw = typeof params.token === 'string' ? params.token.trim() : '';
  await requireSignedInUser(
    `/account/security/2fa/disable/confirm?${new URLSearchParams({ token: tokenRaw })}`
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

  if (status.status === 'not_found' || status.token.kind !== 'two_factor_disable') {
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
              Already confirmed
            </Heading>
          </CardHeader>
          <CardContent>
            <Text>
              You confirmed this earlier. Two-factor authentication is already disabled. You can
              re-enable it any time from <a href="/account/security">your security settings</a>.
            </Text>
          </CardContent>
        </Card>
      </PageShell>
    );
  }

  // status === 'valid' — load recovery code count for the support-link UX.
  // The token has NOT been redeemed yet (this is a read-only pre-render).
  // The form's submit action handles the actual redeem + second-factor verify.
  const recoveryCodesRemaining = await countUnusedRecoveryCodesByUserId(status.token.userId);

  return (
    <PageShell>
      <ConfirmDisableTwoFactorForm
        token={tokenRaw}
        recoveryCodesRemaining={recoveryCodesRemaining}
      />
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
      <Container width="sm">
        <Stack gap={6} align="stretch">
          <Stack gap={2} align="center">
            <Heading level={1} size={2} className="tracking-tight">
              Client Portal
            </Heading>
            <Text variant="muted" className="text-center">
              Account security · Confirm disable 2FA
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
