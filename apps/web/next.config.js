// apps/web/next.config.js
//
// Next.js 16 standalone output configuration.
// PM2 (ecosystem.config.js) runs the standalone server at
// .next/standalone/apps/web/server.js after a `pnpm build`.
//
// Wrapped with withSentryConfig (P0-09) — uploads sourcemaps in CI when
// SENTRY_AUTH_TOKEN is present, no-ops locally.
//
// S183 — Next 16 / Sentry v10 upgrade. The build script passes `--webpack`
// (apps/web/package.json) to keep the Webpack bundler. Next 16 makes Turbopack
// the default `next build` bundler; Turbopack content-addressed-chunks
// `require-in-the-middle` into a name @vercel/nft never traces into
// `.next/standalone`, which is the EXACT cause of the f529923 / S164 ~12-min
// prod outage (500 on every route — the standalone server crashed at
// instrumentation-hook init with "Cannot find module require-in-the-middle").
// Webpack traces it correctly.

const { withSentryConfig } = require('@sentry/nextjs');

// Content-Security-Policy.
//
// ENFORCED: directives that constrain framing, <base>, plugins and where
// forms may post — none of them can stop a page's own scripts running.
// form-action allows Google because the sign-in POST redirects there.
const CSP_ENFORCED = [
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
  "form-action 'self' https://accounts.google.com",
].join('; ');

// REPORT-ONLY: the full policy. Next.js App Router emits inline bootstrap
// scripts without a nonce, hence 'unsafe-inline'; even so, script-src
// still forbids scripts from any host but this one and Cloudflare
// Turnstile. Dev mode needs 'unsafe-eval' for React Refresh.
const CSP_REPORT_ONLY = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === 'production' ? '' : " 'unsafe-eval'"} https://challenges.cloudflare.com`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' https://*.sentry.io",
  'frame-src https://challenges.cloudflare.com',
  "worker-src 'self'",
  "manifest-src 'self'",
  CSP_ENFORCED,
].join('; ');

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',

  // The standalone build needs to know the monorepo root so it can collect
  // workspace-package outputs (@client/db, @client/shared) into the bundle.
  outputFileTracingRoot: require('node:path').join(__dirname, '../../'),

  // S183 — declarative defense for Sentry's OpenTelemetry auto-instrumentation
  // deps (`require-in-the-middle` + `import-in-the-middle` +
  // `@opentelemetry/instrumentation`), which it loads via DYNAMIC
  // require()/import() that the static file-tracer (@vercel/nft) cannot follow.
  //
  // EMPIRICAL NOTE (verified by inspecting `.next/server/chunks` of a Next 16
  // `--webpack` build): with the Webpack bundler, @sentry/nextjs's build plugin
  // BUNDLES `require-in-the-middle` inline into the server chunk
  // (`RequireInTheMiddle` ships inside chunks/*.js, no externalized `require()`),
  // so the standalone server is self-contained and this list is effectively a
  // no-op TODAY. It is kept because (a) it is the Sentry/Next-documented pattern
  // for `output: 'standalone'`, and (b) if a future Sentry/Next patch ever
  // EXTERNALIZES these instead of bundling them, `serverExternalPackages`
  // guarantees Next still traces the real package into
  // `.next/standalone/node_modules` (the Next.js contract: external pkgs are
  // excluded from the bundle but INCLUDED in the file trace) — closing the
  // exact gap that crashed prod at S164 (where Turbopack externalized WITHOUT
  // tracing). The isolated standalone-runtime CI smoke (.github/workflows/
  // ci.yml) is the gate that proves the runtime resolves in a prod-shaped tree.
  serverExternalPackages: [
    'require-in-the-middle',
    'import-in-the-middle',
    '@opentelemetry/instrumentation',
  ],

  // Typed routes for compile-time route validation. Promoted out of
  // `experimental` in Next.js 15.x.
  typedRoutes: true,

  transpilePackages: ['@client/db', '@client/shared', '@client/ui'],

  // Sentry source map upload — handled by GitHub Actions workflow, not here.
  productionBrowserSourceMaps: false,

  poweredByHeader: false,

  // Strict mode catches more bugs in dev; harmless in prod.
  reactStrictMode: true,

  // Admin pages merged or reduced in the admin restructure; old bookmarks
  // land on their replacement.
  async redirects() {
    return [
      { source: '/admin/orchestrator-queues', destination: '/admin/queues', permanent: false },
      {
        source: '/admin/orchestrator-dlq',
        destination: '/admin/queues?tab=dead-letters',
        permanent: false,
      },
      {
        source: '/admin/rate-limit-state',
        destination: '/admin/production-health#rate-limits',
        permanent: false,
      },
      {
        source: '/admin/company-account/:clientId',
        destination: '/admin/company-account',
        permanent: false,
      },
    ];
  },

  // Security headers. The CSP is split in two (see CSP_* below): the
  // directives that cannot break a page are ENFORCED now; the full policy
  // is REPORT-ONLY until a clean run in production shows it is safe to
  // enforce.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: CSP_ENFORCED },
          { key: 'Content-Security-Policy-Report-Only', value: CSP_REPORT_ONLY },
          // HSTS (P0-19)
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=31536000; includeSubDomains; preload',
          },
          {
            // Legacy twin of frame-ancestors 'none' for older browsers.
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
        ],
      },
    ];
  },
};

module.exports = withSentryConfig(nextConfig, {
  // Sentry build-time options (only used when SENTRY_AUTH_TOKEN is set in CI).
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,

  // Suppress source map upload logs in CI output.
  silent: !process.env.CI,

  // Upload a larger set of source maps for prettier stack traces (increases build time).
  widenClientFileUpload: true,

  // Automatically tree-shake Sentry debug-logging statements to reduce bundle
  // size. The flat `disableLogger` option (used pre-S183) is deprecated in v10
  // — moved under `webpack.treeshake.removeDebugLogging` (verified against the
  // installed SentryBuildOptions type).
  webpack: {
    treeshake: {
      removeDebugLogging: true,
    },
  },

  // S183 — Sentry SDK v10 option changes:
  //   - `hideSourceMaps` was REMOVED in v9 (sourcemaps are no longer emitted to
  //     the client bundle by default; deletion is controlled via the
  //     `sourcemaps.*` group). Dropped.
  //   - `dryRun` was REMOVED in v9. The plugin now auto-skips the source-map
  //     upload whenever `authToken` is absent (local dev + the CI standalone
  //     smoke, which deliberately passes no SENTRY_AUTH_TOKEN), so the prior
  //     "dryRun when SENTRY_AUTH_TOKEN is unset" behavior is preserved without
  //     the option.
  // Verified against the installed @sentry/nextjs@10.55.0
  // SentryBuildOptions type (build/types/config/types.d.ts).
});
