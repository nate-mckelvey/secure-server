/**
 * apps/web/types/next-auth.d.ts
 *
 * Module augmentation for Auth.js v5 `Session` and `JWT`.
 *
 * `authTime` (Unix seconds) is when the user signed in — see
 * lib/session-auth-time.ts. The node-runtime auth helpers compare it against
 * `users.session_version_bumped_at` and redirect to
 * `/auth/signin?reauth=required` after a force-reauth.
 *
 * NOTE: we keep `id` as the default Auth.js shape (string | undefined). The
 * session callback already stamps it from `token.sub` for the JWT-strategy
 * hybrid mode.
 */

import 'next-auth';

declare module 'next-auth' {
  interface Session {
    user?: {
      id?: string;
      name?: string | null;
      email?: string | null;
      image?: string | null;
      /** Unix seconds — when the user signed in (not refreshed with the cookie). */
      authTime?: number;
      /**
       * S98 — Set to true when the user has 2FA enrolled AND has not yet
       * passed the 2FA gate on the current session. Middleware redirects
       * to /auth/2fa when this flag is true. Cleared only through
       * lib/session-updates.ts clearTwoFactorGate().
       */
      requires2faVerification?: boolean;
    };
  }
}

declare module 'next-auth/jwt' {
  interface JWT {
    /** Mirrors Session.user.authTime (see above). */
    authTime?: number;
    /** Mirrors Session.user.requires2faVerification (see above). */
    requires2faVerification?: boolean;
  }
}
