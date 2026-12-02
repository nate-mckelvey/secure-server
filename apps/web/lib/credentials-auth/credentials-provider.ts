/**
 * apps/web/lib/credentials-auth/credentials-provider.ts
 *
 * S255 Path PE-2 — composes the Auth.js Credentials provider from the
 * authorize core + the PRODUCTION dependency bundle (real db loaders,
 * verify core, per-IP rate limit, security-event + audit writers).
 *
 * ⚠️ EDGE-SPLIT RULE (S10; the S164-class failure mode): this module
 * pulls in @client/db (mysql2) + bcryptjs — Node-only. It MUST be
 * imported ONLY from apps/web/auth.ts (node-runtime composition), NEVER
 * from auth.config.ts (the edge-safe subset that middleware bundles).
 * edge-split-guard.test.ts source-scans auth.config.ts to keep this
 * durable.
 *
 * DORMANCY CONTRACT: with CREDENTIALS_LOGIN_ENABLED unset (the default),
 * `buildCredentialsProviderList` returns [] — the provider is NOT
 * REGISTERED, /api/auth/* exposes no credentials callback, and behavior
 * is byte-identical to the Google-only era. Pinned by
 * credentials-provider.test.ts.
 */

import Credentials from 'next-auth/providers/credentials';
import type { Provider } from 'next-auth/providers';

import { verifyPasswordAgainstStoredHash } from '@client/shared';
import {
  findCredentialsLoginAccountByEmail,
  persistCredentialsLoginFailure,
  resetCredentialsLoginFailures,
} from '@client/db';

import { auditLog } from '../audit-log';
import { sendSecurityAlert } from '../security-alerts';
import { checkPerIpRateLimit } from '../rate-limit/per-ip';
import { authorizeCredentialsCore, type AuthorizeCredentialsDeps } from './authorize-core';
import { isCredentialsLoginEnabled } from './credentials-login-flag';

/** Production dependency bundle for the authorize core. */
const PROD_DEPS: AuthorizeCredentialsDeps = {
  findAccount: findCredentialsLoginAccountByEmail,
  verifyPassword: verifyPasswordAgainstStoredHash,
  persistFailure: persistCredentialsLoginFailure,
  resetFailures: resetCredentialsLoginFailures,
  checkRateLimit: (xForwardedFor) =>
    checkPerIpRateLimit({ surface: 'credentials_signin', xForwardedFor }),
  recordSecurityEvent: (event) =>
    sendSecurityAlert({
      eventType: event.eventType,
      severity: event.severity,
      payload: event.payload,
      actorUserId: event.actorUserId,
    }),
  writeAudit: (entry) =>
    auditLog({
      actionType: entry.actionType,
      actorUserId: entry.actorUserId,
      payload: entry.payload,
    }),
  now: () => new Date(),
};

/**
 * The provider list fragment for auth.ts composition:
 * `providers: [...authConfig.providers, ...buildCredentialsProviderList()]`.
 *
 * Returns [] unless CREDENTIALS_LOGIN_ENABLED is explicitly on — the
 * dormant default registers NOTHING.
 */
export function buildCredentialsProviderList(env?: Record<string, string | undefined>): Provider[] {
  if (!isCredentialsLoginEnabled(env)) return [];

  return [
    Credentials({
      id: 'credentials',
      name: 'Email and password',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials, request) {
        return authorizeCredentialsCore(
          {
            email: credentials?.email,
            password: credentials?.password,
            xForwardedFor: request?.headers?.get('x-forwarded-for') ?? null,
          },
          PROD_DEPS
        );
      },
    }),
  ];
}
