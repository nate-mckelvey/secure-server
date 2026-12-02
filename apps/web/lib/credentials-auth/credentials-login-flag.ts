/**
 * apps/web/lib/credentials-auth/credentials-login-flag.ts
 *
 * S255 Path PE-2 — the DORMANT-BY-DEFAULT switch for email+password
 * sign-in (the legacy-migration credential path, scope v2 D2v2). Clones
 * the S197 copy-apply-flag shape: explicit allowlisted truthy strings,
 * anything else — including unset — is OFF.
 *
 * With the flag OFF (the default, incl. prod at ship time):
 *   - the Auth.js Credentials provider is NOT REGISTERED at all
 *     (buildCredentialsProviderList returns [] — there is no dormant
 *     code path reachable from /api/auth/*), and
 *   - the /auth/signin page renders the Google button only.
 *
 * Go-live is founder-gated: set CREDENTIALS_LOGIN_ENABLED=1 in prod
 * .env.production + `pm2 startOrReload ecosystem.config.js --update-env`
 * (the S186 reload rule). Rollback = unset + reload.
 */

export const CREDENTIALS_LOGIN_ENABLED_ENV = 'CREDENTIALS_LOGIN_ENABLED';

/**
 * True only when credentials login is explicitly enabled. Accepts '1' /
 * 'true' / 'yes' / 'on' (case-insensitive); anything else — including
 * unset — is dormant. Pure.
 */
export function isCredentialsLoginEnabled(env?: Record<string, string | undefined>): boolean {
  const raw = (env ?? process.env)[CREDENTIALS_LOGIN_ENABLED_ENV];
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}
