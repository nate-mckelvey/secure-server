/**
 * apps/web/app/account/security/confirm/page.tsx
 *
 * S97 — public-facing confirm Server Component for the user-facing
 * self-service force-reauthentication surface. Pre-renders a status-
 * discriminated view from a read-only token lookup BEFORE the user
 * clicks Confirm (email-client-prefetch defense per S95 codification).
 * Closes carry-68 in tandem with the request page at /account/security.
 *
 * Fully public — NO auth gate. /account/security/confirm is in the
 * middleware PUBLIC_PREFIXES allowlist (the request page at
 * /account/security remains gated by requireSignedInUser).
 *
 * Flow:
 *   - GET /account/security/confirm?token=<plaintext> renders a status-
 *     discriminated view based on the page-side loader's read-only
 *     lookup:
 *       * valid → ConfirmForceReauthForm (user clicks → POST → redeem +
 *         session_version_bump + unstable_update).
 *       * already_redeemed → idempotent confirmation banner.
 *       * expired → "this link has expired; request a fresh one" message.
 *       * not_found → generic invalid-link message (no info leak).
 *
 *   - Missing or empty token → generic invalid-link message (same as
 *     not_found; defense against probe enumeration).
 *
 * No mutation on GET — email-client-prefetch defense.
 */

import type { ReactNode } from 'react';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { loadAccountSecurityTokenStatus } from '@/lib/account-security-token-loader';

import { ConfirmForceReauthForm } from './_components/confirm-force-reauth-form';

type SearchParams = Promise<{ token?: string }>;

export default async function AccountSecurityConfirmPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const { token } = await searchParams;
  const trimmed = typeof token === 'string' ? token.trim() : '';

  if (trimmed.length === 0) {
    return <PageShell>{renderInvalidLink()}</PageShell>;
  }

  const status = await loadAccountSecurityTokenStatus({ plaintext: trimmed, now: new Date() });

  if (status.status === 'valid') {
    return (
      <PageShell>
        <ConfirmForceReauthForm token={trimmed} />
      </PageShell>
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
            <Stack gap={3}>
              <Text>
                You confirmed this security action earlier (on{' '}
                {formatYmd(status.previousRedeemedAt)}). Your other sessions are already signed out.
                No further action is needed.
              </Text>
              <Text variant="muted">
                If you didn&apos;t click this link, no harm done — the action was already completed.
              </Text>
            </Stack>
          </CardContent>
        </Card>
      </PageShell>
    );
  }

  if (status.status === 'expired') {
    return (
      <PageShell>
        <Card>
          <CardHeader>
            <Heading level={2} size={4}>
              This confirmation link has expired
            </Heading>
          </CardHeader>
          <CardContent>
            <Stack gap={3}>
              <Text>
                The link expired on {formatYmd(status.token.expiresAt)}. You can request a fresh
                link by visiting <a href="/account/security">your account security page</a> (sign-in
                required).
              </Text>
              <Text variant="muted">
                If you didn&apos;t request this, you can safely ignore the original email.
              </Text>
            </Stack>
          </CardContent>
        </Card>
      </PageShell>
    );
  }

  // not_found — generic invalid-link message; no info leak.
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
              Confirm: sign out of other sessions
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
            This confirmation link is invalid or has been used. If you wanted to sign out of other
            sessions, request a fresh link at{' '}
            <a href="/account/security">your account security page</a> (sign-in required).
          </Text>
        </Stack>
      </CardContent>
    </Card>
  );
}

function formatYmd(d: Date): string {
  try {
    return d.toISOString().slice(0, 10);
  } catch {
    return String(d);
  }
}
