// Auth.js v5 configuration — node-runtime composition (P0-11).
//
// The edge-safe subset (providers, session, callbacks, pages, trustHost)
// lives in `./auth.config.ts` so middleware can import it without pulling
// in Node-only deps. This file spreads that config and adds the parts that
// only run in node-runtime contexts (route handlers, RSC, server actions):
//   - adapter        → @auth/drizzle-adapter, persists users / accounts /
//                      verification_tokens rows (P0-11(a))
//   - events.signIn / events.signOut → write to audit_log + security_events
//   - logger.error   → fans out to sendSecurityAlert (mysql2 + nodemailer)
//
// Strategy: JWT (deliberate; see hybrid-mode note below).
// Provider: Google OAuth only for Phase 0.
//
// JWT + adapter hybrid mode (P0-11(a)):
//   The adapter persists user identity (`users`, `accounts`, and
//   `verification_tokens` rows) on first sign-in, but session state stays
//   in the JWT cookie — `session.strategy: 'jwt'` in `auth.config.ts`.
//   The `user_sessions` table is part of the adapter contract (and lives in
//   the schema) but is NOT written to in this mode.
//
//   Why not flip to `'database'` strategy? The Edge Runtime middleware in
//   `./middleware.ts` calls `NextAuth(authConfig).auth(...)` to validate
//   sessions on every request. Database-strategy validation requires the
//   adapter, which is node-only (mysql2). Flipping the strategy would
//   either re-introduce the mysql2 edge-bundle regression the S10 split
//   was created to fix, or require moving session validation out of edge
//   middleware entirely (a Phase 1+ refactor).
//
//   Hybrid mode is the documented Auth.js v5 production pattern for
//   Next.js apps with edge middleware. It still earns the durable-identity
//   value of the adapter — returning OAuth users are recognized by their
//   `accounts(provider, provider_account_id)` row, account linking works,
//   email magic-links are unblocked once added.
//
// Env vars consumed at runtime (loaded from Cloudways `private_html/.env.production`
// via PM2 env_file in ecosystem.config.js):
//   AUTH_SECRET           — JWT signing key
//   AUTH_URL              — canonical site URL (e.g. https://portal.example.com in prod)
//   AUTH_GOOGLE_ID        — Google OAuth client id
//   AUTH_GOOGLE_SECRET    — Google OAuth client secret
//   DATABASE_URL          — MySQL connection (required by adapter)

import NextAuth from 'next-auth';
import * as Sentry from '@sentry/nextjs';

import authConfig from './auth.config';
import { drizzleAdapter } from './auth-adapter';
import { auditLog } from './lib/audit-log';
import { buildCredentialsProviderList } from './lib/credentials-auth/credentials-provider';
import { sendSecurityAlert } from './lib/security-alerts';
import { decideSignIn, emailDomainForLog } from './lib/sign-in-allowlist';
import { isSessionPastMaxAge, nowSeconds } from './lib/session-auth-time';
import { verifySessionUpdateProof } from './lib/session-update-proof';
import { db, eq, users } from '@client/db';
import { adminScopedQuery } from '@client/shared';

// `unstable_update` is the Auth.js v5 hook for re-minting the JWT cookie
// from a Server Action. Call it only through lib/session-updates.ts, which
// attaches the server-only proof the jwt callback below requires.
export const { handlers, auth, signIn, signOut, unstable_update } = NextAuth({
  ...authConfig,

  // S255 Path PE-2 — DORMANT email+password sign-in for migrated legacy
  // customers. The Credentials provider needs the DB + bcryptjs inside
  // authorize(), both Node-only, so it is composed HERE and never in the
  // edge-safe auth.config.ts that middleware bundles (the S10 split; the
  // S164-class prod-500 failure mode — edge-split-guard.test.ts pins it).
  // With CREDENTIALS_LOGIN_ENABLED unset (default incl. prod at ship
  // time) the helper returns [] and the provider list is Google-only,
  // byte-identical to before.
  providers: [...authConfig.providers, ...buildCredentialsProviderList()],

  // S98 — node-runtime jwt callback override. Extends the edge-safe
  // callback from auth.config.ts with a one-time DB lookup at initial
  // OAuth sign-in to stamp `requires2faVerification` based on whether
  // users.two_factor_enabled_at is set. The flag persists in the JWT
  // until the next sign-in OR lib/session-updates.ts clearTwoFactorGate()
  // after a verified second factor.
  //
  // Why here (not auth.config.ts):
  //   auth.config.ts is the edge-safe subset (consumed by middleware).
  //   Reading the DB requires node-runtime + mysql2; doing so in
  //   auth.config.ts would crash the edge bundle. The middleware-side
  //   NextAuth wrapper never invokes jwt callbacks (it only reads the
  //   already-signed JWT cookie), so this override is safe to define
  //   here.
  //
  // Cost model:
  //   - Initial sign-in: 1 indexed PK SELECT (~ms) — runs once per OAuth
  //     callback. Cached for the JWT's lifetime.
  //   - Subsequent requests: 0 DB reads — the JWT carries the flag.
  //   - unstable_update calls: 0 DB reads — the action passes the new
  //     value as the session payload.
  callbacks: {
    ...authConfig.callbacks,
    // Invite-only gate (lib/sign-in-allowlist.ts). Runs BEFORE the adapter
    // would create a users row, so an uninvited OAuth identity never gets
    // one. Returning false sends the browser to /auth/signin?error=AccessDenied.
    async signIn({ user, account, profile }) {
      const email = user?.email ?? profile?.email ?? null;
      const decision = await decideSignIn(
        { provider: account?.provider, email },
        {
          findUserByEmail: async (normalized) => {
            const rows = await adminScopedQuery('auth.signin_allowlist.lookup', async () =>
              db
                .select({ id: users.id, deletedAt: users.deletedAt })
                .from(users)
                .where(eq(users.email, normalized))
                .limit(1)
            );
            return rows[0] ?? null;
          },
        }
      );
      if (decision.allowed) return true;

      await sendSecurityAlert({
        eventType: 'auth.signin_denied',
        severity: decision.reason === 'lookup_failed' ? 'high' : 'medium',
        payload: {
          provider: account?.provider ?? 'unknown',
          reason: decision.reason,
          emailDomain: emailDomainForLog(email),
        },
      });
      return false;
    },
    async jwt({ token, account, profile, trigger, session }) {
      // Replicate the edge-safe profile/account passthrough from
      // auth.config.ts's jwt callback (this override replaces it).
      if (account && profile) {
        token.email = profile.email ?? token.email;
        token.name = profile.name ?? token.name;
        token.picture = (profile as { picture?: string }).picture ?? token.picture;
      }

      // S98 — initial OAuth sign-in: look up users.two_factor_enabled_at
      // and stamp the flag. `account` is present only at the OAuth
      // callback (not on subsequent requests), so the DB hit fires
      // exactly once per sign-in.
      if (account) {
        const userIdRaw = token.sub;
        if (userIdRaw) {
          const userId = Number(userIdRaw);
          if (Number.isFinite(userId) && userId > 0) {
            try {
              const rows = await db
                .select({ enabled: users.twoFactorEnabledAt })
                .from(users)
                .where(eq(users.id, userId))
                .limit(1);
              token.requires2faVerification = rows[0]?.enabled != null;
            } catch (err) {
              Sentry.captureException(err, { tags: { area: 'auth.jwt.two_factor_lookup' } });
              // Fail CLOSED: an unreadable enrolment must not skip 2FA for a
              // whole session. A user without 2FA who signs in during a DB
              // outage lands on /auth/2fa and simply signs in again once the
              // database is back.
              token.requires2faVerification = true;
            }
          }
        }
      }

      if (trigger === 'signIn' || trigger === 'signUp') {
        token.authTime = nowSeconds();
      }

      // trigger='update' runs for server-side unstable_update() AND for a
      // browser POST to /api/auth/session — whose `session` body the client
      // controls. So the 2FA flag may be RAISED from any update, but
      // clearing it or renewing authTime needs a server-minted proof for
      // this exact user (lib/session-updates.ts → lib/session-update-proof.ts).
      if (trigger === 'update' && session) {
        const payload = session as {
          user?: { requires2faVerification?: boolean };
          renewAuthTime?: boolean;
          sessionUpdateProof?: unknown;
        };
        const flag = payload.user?.requires2faVerification;
        if (flag === true) token.requires2faVerification = true;

        const wantsGrant = flag === false || payload.renewAuthTime === true;
        if (wantsGrant) {
          if (verifySessionUpdateProof(payload.sessionUpdateProof, token.sub)) {
            if (flag === false) token.requires2faVerification = false;
            if (payload.renewAuthTime === true) token.authTime = nowSeconds();
          } else {
            await sendSecurityAlert({
              eventType: 'auth.session_update_refused',
              severity: 'high',
              actorUserId: Number(token.sub) || undefined,
              payload: {
                reason: 'missing_or_invalid_proof',
                clear2fa: flag === false,
                renewAuthTime: payload.renewAuthTime === true,
              },
            });
          }
        }
      }

      // Absolute lifetime, however active the session (see auth.config.ts).
      if (!account && isSessionPastMaxAge(token.authTime)) return null;

      return token;
    },
  },

  // @auth/drizzle-adapter (lazy-wrapped; see ./auth-adapter.ts).
  // Persists user / account / verification_token rows. Session rows
  // remain JWT-only (see header comment).
  adapter: drizzleAdapter,

  // Auth.js v5 events — fire after the corresponding auth flow succeeds.
  // We capture sign-in success and sign-out here; sign-in failures route
  // through `logger.error` below since they short-circuit before any
  // event fires. Volume from a single signed-in user is low (one per
  // session start + end), so emailing on every sign-out is fine for
  // Phase 0; sign-in success writes to audit_log only (no email).
  events: {
    async signIn(message) {
      // `message.user.id` is the Auth.js user id; the adapter populates
      // this from `users.id` (bigint) on first sign-in. Numeric coercion
      // matches the schema.
      const userId = message.user?.id ?? null;
      const actorUserId = userId ? Number(userId) : undefined;
      await auditLog({
        actionType: 'auth.signin_success',
        actorUserId: Number.isFinite(actorUserId) ? actorUserId : undefined,
        payload: {
          provider: message.account?.provider ?? 'unknown',
          isNewUser: message.isNewUser ?? false,
          strategy: 'jwt',
        },
      });
    },
    async signOut(message) {
      // `message.token` is present for jwt strategy; `message.session` for db sessions.
      const userId = 'token' in message ? (message.token?.sub ?? null) : null;
      const actorUserId = userId ? Number(userId) : undefined;
      await Promise.all([
        sendSecurityAlert({
          eventType: 'auth.signout',
          severity: 'low',
          payload: { userId, strategy: 'jwt' },
        }),
        auditLog({
          actionType: 'auth.signout',
          actorUserId: Number.isFinite(actorUserId) ? actorUserId : undefined,
          payload: { strategy: 'jwt' },
        }),
      ]);
    },
  },

  logger: {
    error(error) {
      // Surface to stdout for operator visibility — Sentry-only logging
      // makes prod debugging painful when the error happens before any
      // user record exists (S19 finding: 0 users in prod, signin returns
      // ?error=Configuration with no log trace).
      const cause = (error as Error & { cause?: unknown })?.cause;
      let causeStr = '<no cause>';
      if (cause !== undefined && cause !== null) {
        if (cause instanceof Error) {
          causeStr = `${cause.name}: ${cause.message}\n${cause.stack ?? ''}`;
        } else {
          try {
            causeStr = JSON.stringify(
              cause,
              (_k, v) => {
                if (v instanceof Error) {
                  return { __error: true, name: v.name, message: v.message, stack: v.stack };
                }
                return v;
              },
              2
            );
          } catch {
            causeStr = String(cause);
          }
          // Also dump enumerable own props in case JSON.stringify swallowed
          // non-enumerable Error-like fields.
          const keys = Object.getOwnPropertyNames(cause);
          if (keys.length > 0) {
            const dumped: Record<string, unknown> = {};
            for (const k of keys) {
              dumped[k] = (cause as Record<string, unknown>)[k];
            }
            causeStr += `\nown_props=${JSON.stringify(
              dumped,
              (_k, v) => (v instanceof Error ? { name: v.name, message: v.message } : v),
              2
            )}`;
          }
        }
      }
      console.error(
        '[auth.js error]',
        'name=',
        error?.name ?? 'unknown',
        'message=',
        error?.message ?? String(error),
        'cause=',
        causeStr,
        'stack=',
        error?.stack ?? '<no stack>'
      );
      Sentry.captureException(error, { tags: { component: 'auth.js' } });
      // Sign-in failures (CallbackRouteError, OAuthCallbackError, etc.)
      // surface here as the primary funnel — Auth.js does not fire an
      // `events.signIn` for failed attempts.
      void sendSecurityAlert({
        eventType: 'auth.signin_failure',
        severity: 'high',
        payload: {
          name: error?.name ?? 'unknown',
          message: error?.message ?? String(error),
        },
      });
    },
    warn(code) {
      Sentry.captureMessage(`Auth.js warn: ${code}`, 'warning');
    },
    debug() {
      // no-op in production; Auth.js spams debug events
    },
  },
});
