/**
 * apps/web/app/auth/2fa/page.tsx
 *
 * S98 — Stepped-up authentication landing page. Public per middleware
 * PUBLIC_PREFIXES (the middleware redirect target itself must be
 * unauthenticated-reachable in case the user's partial session is
 * stale). The form on this page calls verifyTwoFactorAtSignInAction
 * which gates on pendingSignInUserId() internally.
 */

import type { ReactNode } from 'react';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { pendingSignInUserId } from '@/lib/auth-helpers';
import { safeRedirectPath } from '@/lib/safe-redirect-path';
import {
  countActivePushSubscriptionsByUserId,
  countActiveWebauthnCredentialsByUserId,
  loadActiveUser2faSecretByUserId,
} from '@client/db';

import { TwoFactorVerifyForm } from './_components/two-factor-verify-form';

interface PageProps {
  searchParams: Promise<{ callbackUrl?: string }>;
}

export default async function TwoFactorVerifyPage(props: PageProps) {
  const params = await props.searchParams;
  const callbackUrl = safeRedirectPath(params.callbackUrl);

  // S102 — surface the WebAuthn primary path when the user has any active
  // hardware-key credentials enrolled. Falls through silently to the
  // TOTP-only form when not signed in or no credentials.
  // S105 — also surface the Push primary path (highest UX priority per Q4)
  // when any active push subscription exists.
  // S113 — also detect email-OTP enrollment. Email-OTP appears IFF the
  // user has NO other mechanism active (TOTP/WebAuthn/Push) — those users
  // already have a stronger primary + recovery codes as fallback. Email-OTP
  // is the PRIMARY mode for users who enrolled via email-OTP only.
  let hasWebauthnEnrolled = false;
  let hasPushEnrolled = false;
  let hasEmailOtpEnrolled = false;
  try {
    const userId = await pendingSignInUserId();
    if (userId !== null) {
      const [wac, psc, totpSecret] = await Promise.all([
        countActiveWebauthnCredentialsByUserId(userId),
        countActivePushSubscriptionsByUserId(userId),
        loadActiveUser2faSecretByUserId(userId),
      ]);
      hasWebauthnEnrolled = wac > 0;
      hasPushEnrolled = psc > 0;
      const hasTotpEnrolled = totpSecret.status === 'active';
      hasEmailOtpEnrolled = !hasTotpEnrolled && !hasWebauthnEnrolled && !hasPushEnrolled;
    }
  } catch {
    // Loader runs on a public path; we MUST NOT throw — render the TOTP-only
    // form as the safe fallback.
    hasWebauthnEnrolled = false;
    hasPushEnrolled = false;
    hasEmailOtpEnrolled = false;
  }

  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Two-factor verification
          </Heading>
          <Text variant="muted">
            {hasPushEnrolled
              ? 'Approve the push notification on one of your devices, or fall back to a security key / authenticator app / recovery code.'
              : hasWebauthnEnrolled
                ? 'Use your security key, or fall back to your authenticator app / recovery code.'
                : hasEmailOtpEnrolled
                  ? 'We’ll email you a 6-digit code. You can also use a recovery code.'
                  : 'Enter the 6-digit code from your authenticator app, or use a recovery code.'}
          </Text>
        </CardHeader>
        <CardContent>
          <TwoFactorVerifyForm
            callbackUrl={callbackUrl}
            hasWebauthnEnrolled={hasWebauthnEnrolled}
            hasPushEnrolled={hasPushEnrolled}
            hasEmailOtpEnrolled={hasEmailOtpEnrolled}
          />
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
              Sign in
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
