/**
 * apps/web/app/account/security/2fa/push/enroll/page.tsx
 *
 * S105 — Server Component for the push 2FA enrollment surface. FOURTH
 * member of the S98 2FA enrollment class.
 *
 * Flow: signed-in user lands here → multi-step client renders Turnstile +
 * "Enable push notifications" CTA → calls Notification.requestPermission()
 * → registers service worker at narrow scope → calls
 * pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })
 * → POSTs the resulting {endpoint, p256dh, auth} to
 * enrollPushSubscriptionAction → success state.
 */

import type { ReactNode } from 'react';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';
import {
  countActivePushSubscriptionsByUserId,
  listActivePushSubscriptionsByUserId,
} from '@client/db';
import {
  MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER,
  getVapidPublicKeyForNewEnrollments,
} from '@client/shared';

import { EnrollPushClient } from './_components/enroll-push-client';

export default async function EnrollPushPage() {
  const user = await requireSignedInUser('/account/security/2fa/push/enroll');
  const activeCount = await countActivePushSubscriptionsByUserId(user.id);
  const subs = await listActivePushSubscriptionsByUserId(user.id);
  const atCap = activeCount >= MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER;
  // S129 — VAPID rotation transition awareness. During a rotation window
  // `VAPID_PUBLIC_KEY_NEW` is set; new enrollments use it so the resulting
  // subscription endpoints survive past cutover. Outside the window the
  // canonical `VAPID_PUBLIC_KEY` is returned. Wrapped to preserve the
  // graceful-degrade UX when neither is set (renders "Push notifications
  // are not configured on this deployment" instead of crashing the page).
  let vapidPublicKey = '';
  try {
    vapidPublicKey = getVapidPublicKeyForNewEnrollments();
  } catch {
    vapidPublicKey = '';
  }

  return (
    <PageShell>
      <Card>
        <CardHeader>
          <Heading level={2} size={4}>
            Enroll push notifications
          </Heading>
          <Text variant="muted">Approve sign-in attempts with a single tap on this device.</Text>
        </CardHeader>
        <CardContent>
          {atCap ? (
            <Stack gap={3}>
              <Text>
                You&apos;ve reached the maximum of{' '}
                <strong>{MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER}</strong> active push subscriptions
                on this account. Remove one before enrolling another.
              </Text>
              <Text variant="caption">
                You currently have {subs.length} active subscription
                {subs.length === 1 ? '' : 's'}.
              </Text>
              <a
                href="/account/security"
                className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground self-start"
              >
                Back to account security
              </a>
            </Stack>
          ) : (
            <EnrollPushClient
              userEmail={user.email}
              vapidPublicKey={vapidPublicKey}
              existingCount={activeCount}
              maxAllowed={MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER}
            />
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
              Push notifications
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
