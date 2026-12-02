// Sentry client-side initialization for the Next.js browser bundle.
//
// S183 — renamed from `sentry.client.config.ts` to `instrumentation-client.ts`,
// the canonical client-init file for @sentry/nextjs v10 (Next.js loads it
// automatically, same as the legacy file did). The Sentry.init config below is
// byte-identical to the prior sentry.client.config.ts; only the filename and the
// added onRouterTransitionStart hook are new.

import * as Sentry from '@sentry/nextjs';

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN ?? process.env.SENTRY_DSN,
  environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ?? 'development',

  tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 1.0,
  replaysOnErrorSampleRate: 1.0,
  replaysSessionSampleRate: process.env.NODE_ENV === 'production' ? 0.05 : 0,

  debug: false,

  integrations: [
    Sentry.replayIntegration({
      maskAllText: true,
      blockAllMedia: true,
    }),
  ],
});

// Instruments App Router client-side navigations (v10 wiring). Without this
// export, soft navigations are not captured as Sentry transactions.
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
