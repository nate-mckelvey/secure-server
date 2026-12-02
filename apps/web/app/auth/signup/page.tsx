/**
 * /auth/signup — invite-only notice page.
 *
 * This portal has no self-serve signup. Accounts are provisioned by the
 * portal administrator (invite email → set-password flow, or admin-set
 * credentials). This page exists because external links and password
 * managers sometimes guess /auth/signup — it explains the invite-based
 * model and points visitors at /auth/signin.
 *
 * Public route — covered by `/auth` in PUBLIC_PREFIXES (middleware.ts).
 * Kept noindex: there is nothing here worth indexing.
 */

import type { Metadata } from 'next';
import Link from 'next/link';

import { Card, CardContent, Container, Heading, Stack, Text } from '@client/ui';

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? 'https://portal.example.com';

export const metadata: Metadata = {
  title: 'Sign Up | Client Portal',
  description: 'Access to this portal is by invitation. Contact your portal administrator.',
  alternates: { canonical: `${SITE_URL}/auth/signup` },
  robots: { index: false, follow: true },
};

export default function SignUpPage() {
  return (
    <main>
      <section className="bg-background py-16 sm:py-24">
        <Container className="max-w-2xl">
          <Card>
            <CardContent className="p-8 sm:p-10">
              <Stack gap={6} className="text-center">
                <Stack gap={3}>
                  <Heading level={1} size={2}>
                    Access is by invitation.
                  </Heading>
                  <Text className="text-base text-muted-foreground">
                    Client Portal doesn&rsquo;t offer self-serve signup. Accounts are created by
                    your portal administrator — if you&rsquo;re expecting access, ask your
                    administrator to send you an invite. Already received one? Follow the link in
                    that email to set your password, then sign in below.
                  </Text>
                </Stack>

                <div className="flex flex-col gap-3 sm:flex-row sm:justify-center">
                  <Link
                    href="/auth/signin"
                    className="inline-flex h-11 items-center justify-center rounded-lg bg-primary px-6 text-base font-medium text-primary-foreground transition-colors hover:bg-primary/90"
                  >
                    Sign in
                  </Link>
                </div>

                <Text className="text-xs text-muted-foreground">
                  Trouble signing in? Contact your portal administrator.
                </Text>
              </Stack>
            </CardContent>
          </Card>
        </Container>
      </section>
    </main>
  );
}
