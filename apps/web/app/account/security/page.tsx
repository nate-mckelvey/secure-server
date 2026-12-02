/**
 * apps/web/app/account/security/page.tsx
 *
 * S97 — request-phase Server Component for the user-facing self-service
 * force-reauthentication surface. The page where the signed-in user
 * clicks "Sign me out of all other sessions" + the Turnstile widget
 * gates the request action. Closes carry-68.
 *
 * Auth gate: requireSignedInUser (S93 helper). Non-signed-in callers
 * get redirected to /auth/signin?callbackUrl=/account/security.
 *
 * The CONFIRM half lives at /account/security/confirm (token-bearing;
 * fully public per middleware PUBLIC_PREFIXES extension).
 */

import type { ReactNode } from 'react';

import * as Sentry from '@sentry/nextjs';

import { Card, CardContent, CardHeader, Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';
import {
  db,
  eq,
  listActivePushSubscriptionsByUserId,
  listActiveTrustedDevicesByUserId,
  listActiveWebauthnCredentialsByUserId,
  loadActiveUser2faSecretByUserId,
  users,
} from '@client/db';
import {
  MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER,
  MAX_ACTIVE_WEBAUTHN_CREDENTIALS_PER_USER,
} from '@client/shared';

import { AuthSecretRotationBanner } from './_components/auth-secret-rotation-banner';
import { PushSubscriptionsList } from './_components/push-subscriptions-list';
import { RequestForceReauthForm } from './_components/request-force-reauth-form';
import { TrustedDevicesList } from './_components/trusted-devices-list';
import { VapidRotationBanner } from './_components/vapid-rotation-banner';
import { WebauthnCredentialsList } from './_components/webauthn-credentials-list';
import {
  AuthSecretRotationBannerConfigError,
  loadAuthSecretRotationBannerConfig,
  type AuthSecretRotationBannerConfig,
} from './_lib/auth-secret-rotation-banner-config';
import {
  VapidRotationBannerConfigError,
  loadVapidRotationBannerConfig,
  type VapidRotationBannerConfig,
} from './_lib/vapid-rotation-banner-config';
import { formatDate } from '@/lib/format/date';

export default async function AccountSecurityPage() {
  const user = await requireSignedInUser('/account/security');
  const bannerConfig = resolveAuthSecretRotationBannerConfig();
  const vapidBannerConfig = resolveVapidRotationBannerConfig();
  const twoFactor = await loadActiveUser2faSecretByUserId(user.id);
  const twoFactorEnrolled = twoFactor.status === 'active';
  const enrolledAt = twoFactorEnrolled ? twoFactor.secret.enrolledAt : null;

  // S102 — load WebAuthn credentials list for the new section.
  const webauthnCredentials = await listActiveWebauthnCredentialsByUserId(user.id);
  const atWebauthnCap = webauthnCredentials.length >= MAX_ACTIVE_WEBAUTHN_CREDENTIALS_PER_USER;

  // S103 — load trusted-device rows for the new section.
  const trustedDevices = await listActiveTrustedDevicesByUserId(user.id);
  // S105 — load push subscription rows for the new section.
  const pushSubscriptions = await listActivePushSubscriptionsByUserId(user.id);
  const atPushCap = pushSubscriptions.length >= MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER;
  const turnstileSiteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? '';

  // S113 — email-OTP enrollment state. Email-OTP shares users.twoFactor-
  // EnabledAt as the global enrolled marker (no per-mechanism column). A
  // user is "email-OTP-enrolled" IFF 2FA is on AND no stronger mechanism is
  // active (TOTP/WebAuthn/Push). The card always renders but its CTA shape
  // depends on this state.
  const userRows = await db
    .select({ twoFactorEnabledAt: users.twoFactorEnabledAt })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);
  const userTwoFactorEnabled = userRows[0]?.twoFactorEnabledAt ?? null;
  const hasStrongerMechanism =
    twoFactorEnrolled || webauthnCredentials.length > 0 || pushSubscriptions.length > 0;
  const emailOtpEnrolled = userTwoFactorEnabled !== null && !hasStrongerMechanism;

  return (
    <PageShell>
      <Stack gap={6} align="stretch">
        <AuthSecretRotationBanner config={bannerConfig} />
        <VapidRotationBanner config={vapidBannerConfig} />
        <Card>
          <CardHeader>
            <Heading level={2} size={4}>
              Two-factor authentication
            </Heading>
            <Text variant="muted">
              Protect your account with a second sign-in step using an authenticator app.
            </Text>
          </CardHeader>
          <CardContent>
            <Stack gap={3}>
              {twoFactorEnrolled ? (
                <>
                  <Text>
                    <strong>Enabled</strong>
                    {enrolledAt ? ` since ${formatDate(enrolledAt.toISOString())}` : '.'}
                  </Text>
                  <Stack gap={2} direction="row">
                    <a
                      href="/account/security/2fa/regenerate-codes"
                      className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground"
                    >
                      Regenerate recovery codes
                    </a>
                    <a
                      href="/account/security/2fa/disable"
                      className="inline-flex items-center justify-center rounded-md bg-destructive px-4 py-2 text-sm font-medium text-destructive-foreground hover:bg-destructive/90"
                    >
                      Disable 2FA
                    </a>
                  </Stack>
                  <Text variant="caption">
                    Disabling 2FA requires email confirmation. Regenerating codes invalidates any
                    unused recovery codes.
                  </Text>
                </>
              ) : (
                <>
                  <Text>
                    <strong>Not enabled.</strong> Adding 2FA significantly reduces the risk of
                    account takeover.
                  </Text>
                  <a
                    href="/account/security/2fa/enroll"
                    className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                  >
                    Set up 2FA
                  </a>
                </>
              )}
            </Stack>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <Heading level={2} size={4}>
              Security keys
            </Heading>
            <Text variant="muted">
              Hardware keys (YubiKey, Titan) and passkeys (Touch ID, Windows Hello, iCloud
              Keychain). Phishing-resistant — recommended.
            </Text>
          </CardHeader>
          <CardContent>
            <Stack gap={3}>
              <WebauthnCredentialsList
                credentials={webauthnCredentials.map((c) => ({
                  credentialId: c.credentialId,
                  deviceName: c.deviceName,
                  createdAt: c.createdAt.toISOString(),
                  lastUsedAt: c.lastUsedAt ? c.lastUsedAt.toISOString() : null,
                }))}
              />
              {atWebauthnCap ? (
                <Text variant="caption">
                  You&apos;ve reached the maximum of {MAX_ACTIVE_WEBAUTHN_CREDENTIALS_PER_USER}{' '}
                  active security keys. Remove one to enroll another.
                </Text>
              ) : (
                <a
                  href="/account/security/2fa/webauthn/enroll"
                  className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground self-start"
                >
                  Add a security key
                </a>
              )}
            </Stack>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <Heading level={2} size={4}>
              Push notifications
            </Heading>
            <Text variant="muted">
              Approve sign-in attempts with a single tap on a trusted browser. Push 2FA uses
              number-matching to defeat push-fatigue attacks.
            </Text>
          </CardHeader>
          <CardContent>
            <Stack gap={3}>
              <PushSubscriptionsList
                subscriptions={pushSubscriptions.map((s) => ({
                  id: s.id,
                  deviceName: s.deviceName,
                  userAgent: s.userAgent,
                  createdAt: s.createdAt.toISOString(),
                  lastUsedAt: s.lastUsedAt ? s.lastUsedAt.toISOString() : null,
                  confirmedAt: s.confirmedAt ? s.confirmedAt.toISOString() : null,
                }))}
                turnstileSiteKey={turnstileSiteKey}
              />
              {atPushCap ? (
                <Text variant="caption">
                  You&apos;ve reached the maximum of {MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER} active
                  push subscriptions. Remove one to enroll another.
                </Text>
              ) : (
                <a
                  href="/account/security/2fa/push/enroll"
                  className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground self-start"
                >
                  Add push notifications
                </a>
              )}
            </Stack>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <Heading level={2} size={4}>
              Email codes
            </Heading>
            <Text variant="muted">
              We email a 6-digit code at sign-in. The weakest 2FA option — use it only if you
              can&apos;t install an authenticator app or security key.
            </Text>
          </CardHeader>
          <CardContent>
            <Stack gap={3}>
              {emailOtpEnrolled ? (
                <>
                  <Text>
                    <strong>Enabled.</strong> We&apos;ll email a 6-digit code to{' '}
                    <strong>{user.email}</strong> at sign-in.
                  </Text>
                  <Stack gap={2} direction="row">
                    <a
                      href="/account/security/2fa/email-otp/disable"
                      className="inline-flex items-center justify-center rounded-md bg-destructive px-4 py-2 text-sm font-medium text-destructive-foreground hover:bg-destructive/90"
                    >
                      Disable email-OTP
                    </a>
                  </Stack>
                  <Text variant="caption">
                    Disabling email-OTP requires email confirmation + a working second factor.
                  </Text>
                </>
              ) : hasStrongerMechanism ? (
                <Text variant="caption">
                  Not enrolled. You already have a stronger 2FA method active above; disable it
                  first if you want to switch to email-OTP.
                </Text>
              ) : (
                <>
                  <Text>
                    <strong>Not enabled.</strong> Use email-OTP only when an authenticator app or
                    security key is not an option.
                  </Text>
                  <a
                    href="/account/security/2fa/email-otp/enroll"
                    className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground self-start"
                  >
                    Set up email-OTP
                  </a>
                </>
              )}
            </Stack>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <Heading level={2} size={4}>
              Trusted devices
            </Heading>
            <Text variant="muted">
              Devices that bypass the 2FA prompt for 30 days. The trust is exactly as strong as the
              2FA factor that minted it.
            </Text>
          </CardHeader>
          <CardContent>
            <TrustedDevicesList
              devices={trustedDevices.map((d) => ({
                id: d.id,
                deviceName: d.deviceName,
                userAgentLabel: d.userAgentLabel,
                truncatedIp: d.truncatedIp,
                trustedAt: d.trustedAt.toISOString(),
                lastUsedAt: d.lastUsedAt ? d.lastUsedAt.toISOString() : null,
                expiresAt: d.expiresAt.toISOString(),
              }))}
              turnstileSiteKey={turnstileSiteKey}
            />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <Heading level={2} size={4}>
              Sign out of other sessions
            </Heading>
            <Text variant="muted">
              If you suspect a stale session is signed in somewhere you don&apos;t recognize, you
              can sign out of all <strong>other</strong> devices in two steps.
            </Text>
          </CardHeader>
          <CardContent>
            <Stack gap={4}>
              <Text>
                We&apos;ll email <strong>{user.email}</strong> a confirmation link. Click the link
                within 1 hour to complete the sign-out. The device you confirm from will{' '}
                <strong>stay</strong> signed in.
              </Text>
              <RequestForceReauthForm userEmail={user.email} />
              <Text variant="caption">
                Limited to 5 requests per 24 hours per account. If you need to act faster, contact{' '}
                <a href="mailto:support@example.com">support@example.com</a>.
              </Text>
            </Stack>
          </CardContent>
        </Card>
      </Stack>
    </PageShell>
  );
}

// Wraps the env-config helper so operator misconfig (NO-SILENT-DISABLE
// throw) never crashes the page for a real user. Sentry captures the
// throw so the operator's smoke-test surfaces it via alerting.
function resolveAuthSecretRotationBannerConfig(): AuthSecretRotationBannerConfig | null {
  try {
    return loadAuthSecretRotationBannerConfig();
  } catch (err) {
    if (err instanceof AuthSecretRotationBannerConfigError) {
      Sentry.captureException(err, { level: 'fatal' });
      return null;
    }
    throw err;
  }
}

// S129 — same defensive wrapping for the VAPID rotation banner config.
function resolveVapidRotationBannerConfig(): VapidRotationBannerConfig | null {
  try {
    return loadVapidRotationBannerConfig();
  } catch (err) {
    if (err instanceof VapidRotationBannerConfigError) {
      Sentry.captureException(err, { level: 'fatal' });
      return null;
    }
    throw err;
  }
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
              Account security
            </Text>
          </Stack>
          {children}
        </Stack>
      </Container>
    </main>
  );
}
