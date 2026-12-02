/**
 * apps/web/lib/credentials-password-reset-token-loader.ts
 *
 * S256 Path PE-3 — server-side READ-ONLY loader for the public
 * /auth/reset-password?token= page GET render. Clones the S97
 * account-security-token-loader (email-client-prefetch defense per the
 * S95 Q1 codification: Gmail GoogleProxy / Outlook Safe Links prefetch
 * GET URLs — the GET phase must never redeem; the POST Server Action
 * does).
 *
 * UNIFORM-FAILURE COLLAPSE (PE-3 scope): unlike the S97 confirm page,
 * which discriminates expired / already-used / invalid in the UI, the
 * reset page renders ONE invalid-link message for every non-valid state
 * — including a VALID token of a DIFFERENT kind (cross-enum REJECT; a
 * probing caller learns nothing about what exists at a hash). The
 * collapse happens HERE so the page component cannot accidentally leak
 * a distinction.
 *
 * 'server-only' import — Node-runtime-only by construction.
 */

import 'server-only';

import {
  CREDENTIALS_PASSWORD_RESET_TOKEN_KIND,
  hashCredentialsPasswordResetToken,
} from '@client/shared';
import { lookupAccountSecurityTokenStatusByHash } from '@client/db';

export type LoadCredentialsPasswordResetTokenStatusResult =
  | { status: 'valid' }
  | { status: 'invalid' };

/**
 * Read-only status check for the reset page's GET render. Returns
 * 'valid' ONLY for an unredeemed, unexpired token of kind
 * 'credentials_password_reset'; everything else collapses to 'invalid'.
 * No token fields are returned — the page needs only the boolean.
 */
export async function loadCredentialsPasswordResetTokenStatus(opts: {
  plaintext: string;
  now: Date;
}): Promise<LoadCredentialsPasswordResetTokenStatusResult> {
  const hash = hashCredentialsPasswordResetToken(opts.plaintext);
  const outcome = await lookupAccountSecurityTokenStatusByHash({ hash, now: opts.now });

  if (outcome.status === 'valid' && outcome.token.kind === CREDENTIALS_PASSWORD_RESET_TOKEN_KIND) {
    return { status: 'valid' };
  }
  return { status: 'invalid' };
}
