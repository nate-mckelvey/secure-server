/**
 * apps/web/app/not-found.tsx — branded 404 surface (S169 Path CT).
 *
 * Restored at S169 after deletion at S165 hotfix #2 (PR #213). The S163–S166
 * homepage-404 bug saga was rooted in Next.js's static prerender of the
 * default not-found route emitting `_not-found.html` into the standalone
 * tree, which Cloudways's Apache `mod_dir` then served for bare `/`
 *.
 *
 * Defense at root cause: `export const dynamic = 'force-dynamic'` keeps
 * this route OUT of the build's static-prerender manifest, so `next build`
 * never emits `_not-found.html` for it. Even if a future Next.js upgrade
 * regresses, the .htaccess `DirectoryIndex disabled` defense from S166
 * remains. Belt + suspenders.
 *
 * UX: minimal inline 404 — apology copy + two CTAs (Home, Contact).
 * No interactivity, no DB read.
 */

import type { Metadata } from 'next';

import { Container, Heading, Stack, Text } from '@client/ui';

// CRITICAL: force-dynamic prevents `next build` from prerendering this route
// into `_not-found.html`. The Cloudways Apache DirectoryIndex saga (S163–S166)
// proved that any static `_not-found.html` in the standalone tree can be
// served for bare `/` requests under certain proxy configurations. Keeping
// this route dynamic is the architectural fix; do NOT remove without
// understanding the S163–S166 incident chain.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Page not found | Client Portal',
  description: 'The page you’re looking for doesn’t exist or has moved.',
  robots: { index: false, follow: false },
};

export default function NotFound() {
  return (
    <main>
      <section className="bg-background py-24 sm:py-32">
        <Container className="max-w-3xl">
          <Stack gap={6} className="text-center">
            <Text className="text-sm font-semibold uppercase tracking-wide text-primary">404</Text>
            <Heading level={1} size={1}>
              We couldn&rsquo;t find that page.
            </Heading>
            <Text className="mx-auto max-w-xl text-lg text-muted-foreground">
              The page you&rsquo;re looking for doesn&rsquo;t exist, or it&rsquo;s moved. If you
              followed a link to get here, let us know — we&rsquo;ll fix it.
            </Text>
            <div className="flex flex-wrap justify-center gap-3">
              <a
                href="/"
                className="inline-flex h-11 items-center justify-center rounded-lg bg-primary px-6 text-base font-medium text-primary-foreground transition-colors hover:bg-primary/90"
              >
                Take me home
              </a>
              <a
                href="/contact.html"
                className="inline-flex h-11 items-center justify-center rounded-lg border border-border bg-secondary px-6 text-base font-medium text-secondary-foreground transition-colors hover:bg-muted"
              >
                Report a broken link
              </a>
            </div>
          </Stack>
        </Container>
      </section>
    </main>
  );
}
