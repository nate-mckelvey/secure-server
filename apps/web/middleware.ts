// Auth.js v5 route protection middleware (P0-11).
//
// Default-deny: every route requires an authenticated session unless its path
// is in the allowlist below. Per-route guards (role checks, plan gates) land
// later — this is the global outer ring.
//
// To allow a new public path, add it to PUBLIC_PREFIXES. Match is "exact
// equals OR starts-with prefix + '/'", so '/api/health' covers '/api/health'
// only, while '/api/auth' covers all of '/api/auth/*'.

// Middleware runs in the Edge Runtime which CANNOT bundle Node-only deps
// (mysql2 → node:diagnostics_channel). We import the edge-safe `authConfig`
// directly and build a fresh `auth` wrapper here, instead of importing the
// full `@/auth` module that pulls in DB-touching events / logger handlers.
//
// See `./auth.config.ts` for the edge-safe subset and `./auth.ts` for the
// node-runtime composition.

import NextAuth from 'next-auth';
import { NextResponse } from 'next/server';

import authConfig from './auth.config';
import {
  TRUST_DEVICE_APPLIED_MARKER_COOKIE_NAME,
  verifyTrustDeviceCookieValue,
} from './lib/trust-device-cookie';

const TRUSTED_DEVICE_COOKIE_NAME_EDGE = 'portal_trusted_device';
const TRUSTED_DEVICE_BYPASS_PATH = '/api/auth/trusted-device-bypass';

const { auth } = NextAuth(authConfig);

const PUBLIC_PREFIXES = [
  '/', // landing (exact match only; redirects to /auth/signin or /admin)
  '/auth', // /auth/signin, /auth/error, /auth/2fa etc.
  '/login', // legacy-URL parity; server component redirects to /auth/signin
  '/account/security/confirm', // user-facing self-service force-reauth confirm (token-bearing; the request side at /account/security STAYS gated)
  '/account/security/2fa/disable/confirm', // token-bearing disable-2FA confirm
  '/account/security/2fa/regenerate-codes/confirm', // token-bearing regenerate-codes confirm
  '/account/security/2fa/trusted-devices', // token-bearing trusted-device per-device + untrust-all confirm (broad prefix; actions internally check signed-in)
  '/account/security/2fa/webauthn/disable', // token-bearing webauthn per-credential disable confirm (broad prefix)
  '/account/security/2fa/push/disable', // token-bearing push per-subscription disable confirm (broad prefix; actions internally check signed-in)
  '/account/security/2fa/email-otp/disable/confirm', // token-bearing email-OTP disable confirm
  '/api/auth', // Auth.js handler routes
  '/api/health', // uptime / deploy smoke
  '/api/turnstile/verify', // Pre-auth bot check; reachable from public forms
  '/api/mcp', // agent MCP client → us; bearer-auth'd
];

// S98 — the 2FA verify page: signed-in users are redirected HERE when
// their JWT carries `requires2faVerification=true`. Users without that
// flag CAN visit it directly too (they just see "no enrollment" UX);
// it's safe to make exempt from the global auth gate because the
// action checks signed-in state itself.
const TWO_FACTOR_VERIFY_PATH = '/auth/2fa';

function isPublicPath(pathname: string): boolean {
  for (const prefix of PUBLIC_PREFIXES) {
    if (pathname === prefix) return true;
    if (prefix !== '/' && pathname.startsWith(prefix + '/')) return true;
  }
  return false;
}

export default auth(async (req) => {
  const pathname = req.nextUrl.pathname;

  if (isPublicPath(pathname)) {
    return NextResponse.next();
  }

  if (!req.auth) {
    const signInUrl = new URL('/auth/signin', req.url);
    signInUrl.searchParams.set('callbackUrl', req.nextUrl.pathname + req.nextUrl.search);
    return NextResponse.redirect(signInUrl);
  }

  // S98 — 2FA gate. If the user is signed in but has not yet passed
  // their 2FA verify on this session, redirect to /auth/2fa with the
  // original destination preserved as ?callbackUrl. Pure JWT flag
  // check; no DB read; edge-safe.
  //
  // S103 — Trusted-device bypass extension. BEFORE redirecting to /auth/2fa,
  // check for the `portal_trusted_device` cookie. If present + valid HMAC
  // (edge-runtime-safe Web Crypto check), redirect to the node-runtime
  // bypass route which does the DB lookup + unstable_update. The
  // `portal_trust_applied` marker cookie short-circuits subsequent
  // middleware passes within the session (set by the bypass route
  // after success). Codified S103 footgun: middleware MUST NOT touch
  // @client/db (edge runtime cannot bundle mysql2).
  //
  // The /auth/2fa path itself is exempt (it's where the redirect
  // lands) — the second condition lets the user actually load the
  // verify page without infinite-redirecting.
  const requires2fa =
    (req.auth.user as { requires2faVerification?: boolean } | undefined)
      ?.requires2faVerification === true;
  if (requires2fa && pathname !== TWO_FACTOR_VERIFY_PATH) {
    const trustApplied = req.cookies.get(TRUST_DEVICE_APPLIED_MARKER_COOKIE_NAME)?.value;
    const trustCookie = req.cookies.get(TRUSTED_DEVICE_COOKIE_NAME_EDGE)?.value;
    if (!trustApplied && trustCookie) {
      const verify = await verifyTrustDeviceCookieValue(trustCookie);
      if (verify.ok) {
        const bypassUrl = new URL(TRUSTED_DEVICE_BYPASS_PATH, req.url);
        bypassUrl.searchParams.set('next', req.nextUrl.pathname + req.nextUrl.search);
        return NextResponse.redirect(bypassUrl);
      }
    }
    const twoFaUrl = new URL(TWO_FACTOR_VERIFY_PATH, req.url);
    twoFaUrl.searchParams.set('callbackUrl', req.nextUrl.pathname + req.nextUrl.search);
    return NextResponse.redirect(twoFaUrl);
  }

  return NextResponse.next();
});

export const config = {
  // Run on every request except Next.js internals, static files, and the
  // public API routes that should never invoke the Auth.js wrapper.
  //
  // /api/auth/*           — Auth.js handlers (would loop)
  // /api/health           — uptime / deploy smoke; must never depend on auth
  // /api/turnstile/verify — pre-auth bot check; reachable from public forms
  //
  // Skipping these at the matcher level (not just inside the handler) avoids
  // invoking auth() on requests where a malformed X-Forwarded-Host could
  // crash URL construction before our handler runs.
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|api/auth|api/health|api/turnstile/verify|.*\\..*).*)',
  ],
};
