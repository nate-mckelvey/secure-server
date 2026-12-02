// /auth/signin — branded sign-in page (P0-11(b) carry-over → P0-16).
//
// Server component. Renders a centered card with the brand wordmark and a
// Google sign-in button bound to the Auth.js v5 `signIn` server action.
//
// Auth.js error codes surface here via the `error` query param (configured
// in apps/web/auth.config.ts as `pages.error: '/auth/signin'`). We translate
// the most common ones into human-readable text rather than dumping the
// raw code at the user.

import { AuthError } from 'next-auth';
import { redirect } from 'next/navigation';

import { signIn } from '@/auth';
import { isCredentialsLoginEnabled } from '@/lib/credentials-auth/credentials-login-flag';
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  Container,
  Heading,
  Input,
  Stack,
  Text,
} from '@client/ui';

type SearchParams = Promise<{ callbackUrl?: string; error?: string; reauth?: string }>;

const ERROR_COPY: Record<string, string> = {
  OAuthAccountNotLinked:
    'This email is already registered with a different sign-in method. Use the original method to continue.',
  AccessDenied: 'Sign-in was cancelled or the account is not authorized.',
  Configuration: 'Sign-in is temporarily unavailable. Try again in a moment.',
  Verification: 'The sign-in link is no longer valid. Request a new one.',
  // S255 PE-2 — the ONE message for every credentials failure mode
  // (unknown email / wrong password / locked / deleted): enumeration-safe.
  CredentialsSignin: 'Email or password is incorrect. Try again.',
};

/**
 * S93 — banner copy for the `reauth=required` query param flag. Set by the
 * node-runtime auth helpers (requireFounder / requireWorkflowAccess /
 * requireSignedInUser) when they detect that the JWT was issued BEFORE the
 * most recent admin-initiated force-reauth event on the user. The user
 * needs to sign in via Google again; a fresh JWT will be minted with
 * iat > bumped_at and access restored immediately.
 */
const REAUTH_REQUIRED_COPY =
  'For your account security, an administrator has asked you to sign in again. Click below to continue with Google.';

function GoogleMark() {
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.76h3.55c2.08-1.92 3.29-4.74 3.29-8.09Z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.55-2.76c-.99.66-2.25 1.06-3.73 1.06-2.87 0-5.3-1.94-6.16-4.54H2.18v2.84A11 11 0 0 0 12 23Z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.1A6.6 6.6 0 0 1 5.5 12c0-.73.13-1.44.34-2.1V7.06H2.18a11 11 0 0 0 0 9.88l3.66-2.84Z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1A11 11 0 0 0 2.18 7.06l3.66 2.84C6.7 7.32 9.13 5.38 12 5.38Z"
      />
    </svg>
  );
}

export default async function SignInPage({ searchParams }: { searchParams: SearchParams }) {
  // '/' routes each role to its own landing page (app/page.tsx) — not every
  // role has chat.
  const { callbackUrl = '/', error, reauth } = await searchParams;
  const errorMessage = error
    ? (ERROR_COPY[error] ?? `Sign-in failed (${error}). Try again.`)
    : null;
  const reauthRequired = reauth === 'required';
  // S255 PE-2 — email+password sign-in for migrated legacy customers.
  // DORMANT by default: with CREDENTIALS_LOGIN_ENABLED unset the form is
  // absent and this page is byte-identical to the Google-only era (the
  // provider itself is also unregistered — see auth.ts).
  const credentialsEnabled = isCredentialsLoginEnabled();

  return (
    <main className="min-h-screen flex items-center justify-center bg-muted/40 px-4 py-12">
      <Container width="sm">
        <Stack gap={6} align="stretch">
          <Stack gap={2} align="center">
            <Heading level={1} size={2} className="tracking-tight">
              Client Portal
            </Heading>
            <Text variant="muted" className="text-center">
              Example Client operations portal — sign in to continue.
            </Text>
          </Stack>

          <Card>
            <CardHeader>
              <Heading level={2} size={4}>
                Sign in
              </Heading>
              <Text variant="muted">
                {reauthRequired
                  ? 'Re-authenticate with Google to restore access.'
                  : 'Use your Google account to continue.'}
              </Text>
            </CardHeader>

            <CardContent>
              <Stack gap={4}>
                {reauthRequired ? (
                  <div
                    role="status"
                    className="rounded-md border border-amber-300/40 bg-amber-50 px-3 py-2 text-sm text-amber-900"
                  >
                    {REAUTH_REQUIRED_COPY}
                  </div>
                ) : null}
                {errorMessage ? (
                  <div
                    role="alert"
                    className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
                  >
                    {errorMessage}
                  </div>
                ) : null}

                <form
                  action={async () => {
                    'use server';
                    await signIn('google', { redirectTo: callbackUrl });
                  }}
                >
                  <Button
                    type="submit"
                    variant="secondary"
                    size="lg"
                    className="w-full"
                    leadingIcon={<GoogleMark />}
                  >
                    Continue with Google
                  </Button>
                </form>

                {credentialsEnabled ? (
                  <>
                    <div className="flex items-center gap-3" aria-hidden="true">
                      <div className="h-px flex-1 bg-border" />
                      <Text variant="caption">or</Text>
                      <div className="h-px flex-1 bg-border" />
                    </div>

                    <form
                      action={async (formData: FormData) => {
                        'use server';
                        try {
                          await signIn('credentials', {
                            email: formData.get('email'),
                            password: formData.get('password'),
                            redirectTo: callbackUrl,
                          });
                        } catch (err) {
                          if (err instanceof AuthError) {
                            // Uniform failure surface: every credentials
                            // failure renders the ONE CredentialsSignin
                            // message above (enumeration-safe).
                            redirect(
                              `/auth/signin?error=${encodeURIComponent(
                                err.type === 'CredentialsSignin' ? 'CredentialsSignin' : err.type
                              )}`
                            );
                          }
                          // Success path: signIn throws NEXT_REDIRECT —
                          // rethrow so Next.js performs the redirect.
                          throw err;
                        }
                      }}
                    >
                      <Stack gap={3}>
                        <Input
                          type="email"
                          name="email"
                          autoComplete="email"
                          placeholder="you@company.com"
                          aria-label="Email"
                          required
                        />
                        <Input
                          type="password"
                          name="password"
                          autoComplete="current-password"
                          placeholder="Password"
                          aria-label="Password"
                          required
                        />
                        <Button type="submit" variant="secondary" size="lg" className="w-full">
                          Sign in with email
                        </Button>
                        {/* S256 PE-3 — forgot/reset flow; same flag, so the
                            link exists only when the form does. */}
                        <Text variant="caption" className="text-center">
                          <a href="/auth/forgot-password">Forgot password?</a>
                        </Text>
                      </Stack>
                    </form>
                  </>
                ) : null}

                <Text variant="caption" className="text-center">
                  By continuing, you agree to the Client Portal terms of service.
                </Text>
              </Stack>
            </CardContent>
          </Card>
        </Stack>
      </Container>
    </main>
  );
}
