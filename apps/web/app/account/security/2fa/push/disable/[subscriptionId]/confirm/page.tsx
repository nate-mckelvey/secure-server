/**
 * apps/web/app/account/security/2fa/push/disable/[subscriptionId]/confirm/page.tsx
 *
 * S105 — GET-confirm preview page for the per-subscription push disable
 * flow. Token-bearing; listed in middleware PUBLIC_PREFIXES, gated here
 * instead (below). Email-client-prefetch defense per S95
 * codification: GET reads + previews; POST-redeem happens only on click.
 *
 * Requires the owner's own signed-in, 2FA-verified session (the action
 * re-checks it): an emailed link alone must not weaken 2FA.
 */

import type { ReactNode } from 'react';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';

import { ConfirmDisablePushForm } from './_components/confirm-disable-push-form';

interface Props {
  params: Promise<{ subscriptionId: string }>;
  searchParams: Promise<{ token?: string }>;
}

export default async function ConfirmDisablePushPage({ params, searchParams }: Props) {
  const { subscriptionId } = await params;
  const { token } = await searchParams;
  await requireSignedInUser(
    `/account/security/2fa/push/disable/${encodeURIComponent(subscriptionId)}/confirm?${new URLSearchParams({ token: token ?? '' })}`
  );
  const subscriptionIdNum = Number(subscriptionId);
  const hasToken = typeof token === 'string' && token.trim().length > 0;
  const hasSubscriptionId = Number.isFinite(subscriptionIdNum) && subscriptionIdNum > 0;

  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Remove push subscription
          </Heading>
        </CardHeader>
        <CardContent>
          {!hasToken || !hasSubscriptionId ? (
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
                Confirming below removes this push subscription. Sign-in from that device will
                require another 2FA method (TOTP, security key, or trusted device). Other push
                subscriptions are unaffected.
              </Text>
              <ConfirmDisablePushForm token={token} subscriptionId={subscriptionIdNum} />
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
              Remove push subscription confirmation
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
