/**
 * apps/web/lib/account-security-token-loader.ts
 *
 * S97 — server-side read-only loader for the public
 * /account/security/confirm page. Pre-render status discriminator that
 * fires on the GET request BEFORE the user clicks Confirm.
 *
 * Email-client-prefetch defense (S95 Q1 codification): the page MUST NOT
 * mutate on GET because Gmail's GoogleProxy + Outlook's Safe Links
 * pre-fetch URLs during inbox-side spam scanning. A pure GET redeem
 * would auto-confirm force-reauths users never clicked. So this loader
 * is read-only (calls `lookupAccountSecurityTokenStatusByHash`); the
 * actual UPDATE + session_version_bump fires from the Server Action
 * POST handler in confirm/actions.ts.
 *
 * Importing 'server-only' here makes this file Node-runtime-only — the
 * client-side bundler refuses to include it, defense against accidental
 * use in a client component.
 */

import 'server-only';

import { hashAccountSecurityToken } from '@client/shared';
import { lookupAccountSecurityTokenStatusByHash } from '@client/db';
import type { LookupAccountSecurityTokenOutcome } from '@client/db';

export type LoadAccountSecurityTokenStatusResult = LookupAccountSecurityTokenOutcome;

/**
 * Pure-by-side-effect server-side loader for the /account/security/confirm
 * page's GET render. Takes the URL-supplied plaintext token, hashes it,
 * and queries the account_security_tokens table for the row + computed
 * status.
 *
 * Returns the discriminated outcome verbatim from the schema-adjacent
 * helper — caller switches on `status` for rendering.
 *
 * `now` is supplied by the caller for testability + to keep the result
 * deterministic within a single page render.
 */
export async function loadAccountSecurityTokenStatus(opts: {
  plaintext: string;
  now: Date;
}): Promise<LoadAccountSecurityTokenStatusResult> {
  const hash = hashAccountSecurityToken(opts.plaintext);
  return lookupAccountSecurityTokenStatusByHash({ hash, now: opts.now });
}
