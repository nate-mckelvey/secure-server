// Auth.js v5 — edge-safe configuration subset.
//
// This file is imported by `middleware.ts` (which runs in the Edge Runtime
// and CANNOT bundle Node-only deps like mysql2) and re-exported with
// node-runtime additions in `auth.ts`. The split is the standard Auth.js v5
// pattern when callbacks/events touch a Node-only DB driver.
//
// Edge-safe content lives here (providers, session config, pages, JWT
// callback, session callback, trustHost). Node-only content (events that
// touch the DB, logger that fans out to mailer + DB) stays in `auth.ts`.

import type { NextAuthConfig } from 'next-auth';
import Google from 'next-auth/providers/google';

import { SESSION_MAX_AGE_SECONDS, isSessionPastMaxAge } from './lib/session-auth-time';

export default {
  providers: [
    Google({
      clientId: process.env.AUTH_GOOGLE_ID,
      clientSecret: process.env.AUTH_GOOGLE_SECRET,
      // Auto-link a new Google `sub` to an existing user with the same
      // verified email. Safe for Google (always returns a verified email,
      // so the impersonation risk the "dangerous" label warns about does
      // not apply). Heals OAuthAccountNotLinked when AUTH_GOOGLE_ID is
      // rotated or the user signs in via a different Google identity
      // (Workspace vs. personal) for the same email.
      allowDangerousEmailAccountLinking: true,
    }),
  ],

  session: { strategy: 'jwt', maxAge: SESSION_MAX_AGE_SECONDS },

  pages: {
    // Custom unstyled sign-in page at /auth/signin (P0-11 placeholder);
    // branded UI ships with the design system task.
    signIn: '/auth/signin',
    error: '/auth/signin',
  },

  callbacks: {
    // Both callbacks run in the Edge middleware path AND in node route
    // handlers. They must not touch the DB or any Node-only API. They
    // just shuffle JWT and session fields. Sign-in always runs the node
    // callback in auth.ts, which stamps `authTime`; here a session past its
    // absolute lifetime is dropped (null makes Auth.js clear the cookie).
    async jwt({ token, account, profile }) {
      if (account && profile) {
        token.email = profile.email ?? token.email;
        token.name = profile.name ?? token.name;
        token.picture = (profile as { picture?: string }).picture ?? token.picture;
      }
      if (!account && isSessionPastMaxAge(token.authTime)) return null;
      return token;
    },

    async session({ session, token }) {
      if (session.user && token.sub) {
        session.user.id = token.sub;
      }
      // S93 — expose the sign-in time so the node-runtime auth helpers can
      // compare it against users.session_version_bumped_at and redirect to
      // /auth/signin?reauth=required after a force-reauth. NOT `iat`: Auth.js
      // re-stamps that on every cookie refresh (lib/session-auth-time.ts).
      if (session.user && typeof token.authTime === 'number') {
        session.user.authTime = token.authTime;
      }
      // S98 — expose the 2FA-required flag onto the session so the edge
      // middleware can short-circuit to /auth/2fa without a DB read.
      // Pure property access; edge-safe. The flag itself is set in the
      // jwt callback at JWT-mint time (which runs in node-runtime via
      // /api/auth/* handlers).
      if (session.user && typeof token.requires2faVerification === 'boolean') {
        (session.user as { requires2faVerification?: boolean }).requires2faVerification =
          token.requires2faVerification;
      }
      return session;
    },
  },

  trustHost: true,
} satisfies NextAuthConfig;
