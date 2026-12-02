/**
 * app/global-error.tsx — root-level error boundary (S183).
 *
 * Added as part of the @sentry/nextjs v10 instrumentation. Next.js only renders
 * this boundary when the ROOT layout itself throws during render — the one
 * error surface that `instrumentation.ts` + `onRequestError` do NOT cover.
 * Without it, App Router React-render errors are not reported to Sentry (the
 * SDK build warning flagged exactly this gap).
 *
 * Deliberately dependency-free: this renders only when the app is already
 * broken, so it must not import the design system / any client component that
 * could itself throw. Plain markup + inline styles only. It does not change any
 * working path — it replaces Next's default root-crash page with one that also
 * reports to Sentry.
 */

'use client';

import * as Sentry from '@sentry/nextjs';
import { useEffect } from 'react';

export default function GlobalError({
  error,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontFamily:
            'ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif',
          background: '#0b0b0c',
          color: '#fafafa',
        }}
      >
        <main style={{ maxWidth: '32rem', padding: '2rem', textAlign: 'center' }}>
          <p
            style={{
              fontSize: '0.875rem',
              letterSpacing: '0.08em',
              textTransform: 'uppercase',
              opacity: 0.6,
            }}
          >
            Something went wrong
          </p>
          <h1 style={{ fontSize: '1.5rem', margin: '0.5rem 0 1rem' }}>
            We hit an unexpected error.
          </h1>
          <p style={{ opacity: 0.8, lineHeight: 1.6 }}>
            The team has been notified. Please try again in a moment.
          </p>
          <a
            href="/"
            style={{
              display: 'inline-block',
              marginTop: '1.5rem',
              padding: '0.625rem 1.25rem',
              borderRadius: '0.5rem',
              background: '#fafafa',
              color: '#0b0b0c',
              textDecoration: 'none',
              fontWeight: 600,
            }}
          >
            Take me home
          </a>
        </main>
      </body>
    </html>
  );
}
