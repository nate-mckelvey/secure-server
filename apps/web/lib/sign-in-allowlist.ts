/**
 * apps/web/lib/sign-in-allowlist.ts
 *
 * The portal is invite-only: an account exists because a founder created it
 * at /admin/users, never because someone completed an OAuth handshake. This
 * is the decision behind the Auth.js `signIn` callback in auth.ts.
 *
 * Without it, the Drizzle adapter auto-provisions ANY identity the provider
 * accepts (any Google account; once Entra is on, any account the tenant
 * issues) as an untyped `client_user` — and an untyped user lands on the
 * portal-default orchestrator, the agent with every registered tool.
 *
 * Rules:
 *   - Credentials sign-ins pass: authorize() already required an existing,
 *     non-deleted account.
 *   - Every other provider must present an email that matches a users row
 *     that is not soft-deleted.
 *   - A lookup error DENIES. Sign-in is the outer boundary; a DB blip may
 *     lock someone out for a minute, but must never let a stranger in.
 *
 * All collaborators are injected so the matrix is unit-tested without
 * Auth.js or a DB. The production wiring lives in auth.ts.
 */

import { normalizeCredentialsEmail } from '@client/shared';

export type SignInDenyReason = 'no_email' | 'not_invited' | 'deactivated' | 'lookup_failed';

export type SignInDecision =
  | { allowed: true; userId: number | null }
  | { allowed: false; reason: SignInDenyReason };

export interface SignInAllowlistUser {
  id: number;
  deletedAt: Date | null;
}

export interface SignInAllowlistDeps {
  findUserByEmail: (email: string) => Promise<SignInAllowlistUser | null>;
}

export const CREDENTIALS_PROVIDER_ID = 'credentials';

export async function decideSignIn(
  input: { provider: string | null | undefined; email: string | null | undefined },
  deps: SignInAllowlistDeps
): Promise<SignInDecision> {
  if (input.provider === CREDENTIALS_PROVIDER_ID) return { allowed: true, userId: null };

  const email = normalizeCredentialsEmail(input.email);
  if (!email) return { allowed: false, reason: 'no_email' };

  let user: SignInAllowlistUser | null;
  try {
    user = await deps.findUserByEmail(email);
  } catch {
    return { allowed: false, reason: 'lookup_failed' };
  }

  if (!user) return { allowed: false, reason: 'not_invited' };
  if (user.deletedAt !== null) return { allowed: false, reason: 'deactivated' };
  return { allowed: true, userId: user.id };
}

/** Domain part only — enough to tell staff from strangers in the security log without storing the address. */
export function emailDomainForLog(email: string | null | undefined): string | null {
  const normalized = normalizeCredentialsEmail(email);
  if (!normalized) return null;
  return normalized.slice(normalized.lastIndexOf('@') + 1);
}
