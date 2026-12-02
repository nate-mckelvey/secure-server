// Sentry server-side initialization for Node.js runtime in Next.js.
// Called from instrumentation.ts when process.env.NEXT_RUNTIME === 'nodejs'.

import * as Sentry from '@sentry/nextjs';

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'development',

  tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 1.0,

  debug: false,
});
