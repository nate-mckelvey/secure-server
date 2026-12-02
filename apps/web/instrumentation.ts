// Next.js 16 instrumentation hook. Runs once per server start.
// Routes Sentry init to the correct runtime config.
//
// S183 — bumped to @sentry/nextjs v10. `onRequestError` is now re-exported
// (the canonical v10 wiring) so Sentry captures errors thrown inside nested
// React Server Components, which the SDK init alone does not surface. The
// register() pattern (conditional import on NEXT_RUNTIME) is unchanged from
// the v8 setup and remains correct for v10.

import * as Sentry from '@sentry/nextjs';

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./sentry.server.config');
  }

  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config');
  }
}

// Captures errors from nested React Server Components (Next.js
// `onRequestError` hook; requires @sentry/nextjs ≥ 8.28.0 + Next ≥ 15).
export const onRequestError = Sentry.captureRequestError;
