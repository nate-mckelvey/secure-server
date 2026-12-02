/**
 * scripts/ops/gen-env-production.mjs
 *
 * Generate a complete `.env.production` for this portal with FRESH secrets:
 * AUTH_SECRET, TOTP_ENCRYPTION_KEY, CLIENT_CONNECTIONS_ENCRYPTION_KEY, the
 * MCP bearer (64 chars), and a VAPID P-256 pair (web-push base64url format).
 * Panel-only / account-owned values are emitted as `<FILL:...>` placeholders.
 *
 * SECRETS HYGIENE (non-negotiable):
 *   - The output file goes OUTSIDE the repo (pass --out; refuses to write
 *     inside a git work tree unless --force-in-repo).
 *   - Flow: generate → copy values to your password manager → put
 *     the file at private_html/.env.production on the server → DELETE the
 *     local copy. Never commit it, never leave it on disk.
 *
 * Usage:
 *   node scripts/ops/gen-env-production.mjs --out C:/path/outside/repo/env-production-<client>.txt
 *   node scripts/ops/gen-env-production.mjs --stdout            # print, no file
 *
 * Client identity (domain, bearer var name, slug) is read from
 * client.config.json at the repo root.
 */

import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cfg = JSON.parse(readFileSync(resolve(repoRoot, 'client.config.json'), 'utf8'));

const args = process.argv.slice(2);
function argValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
const OUT = argValue('--out');
const STDOUT = args.includes('--stdout');
const FORCE_IN_REPO = args.includes('--force-in-repo');

if (!OUT && !STDOUT) {
  console.error('gen-env-production: pass --out <path-outside-repo> or --stdout');
  process.exit(2);
}

const b64 = (buf) => buf.toString('base64');
const b64url = (buf) => buf.toString('base64url');

/** VAPID P-256 pair in the web-push library's base64url format. */
function generateVapidKeys() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  const publicKey = b64url(Buffer.concat([Buffer.from([0x04]), x, y]));
  return { publicKey, privateKey: jwk.d };
}

const vapid = generateVapidKeys();
const domain = cfg.portal?.domain;
const slug = cfg.client?.slug ?? 'client';
const bearerVar = cfg.mcpBearerEnvVar ?? 'CLIENT_MCP_BEARER_TOKEN';
if (!domain) {
  console.error('gen-env-production: client.config.json portal.domain is not set');
  process.exit(2);
}

const lines = `# ============================================================================
# ${cfg.portal?.productName ?? 'Client Portal'} — PRODUCTION environment (${domain})
# Generated ${new Date().toISOString()} by scripts/ops/gen-env-production.mjs
#
# 1. Copy every generated secret into your password manager.
# 2. Replace each <FILL:...> with the real value (Cloudways panel, DevJock, etc).
# 3. Place at private_html/.env.production on the server (OUTSIDE the webroot).
# 4. DELETE this local file. Never commit it.
# ============================================================================

# ---- Core -------------------------------------------------------------------
NODE_ENV=production
DATABASE_URL=<FILL:cloudways-db-url mysql://user:pass@127.0.0.1:3306/dbname>
DATABASE_POOL_SIZE_WEB=10
NEXT_PUBLIC_SITE_URL=https://${domain}
LOG_LEVEL=info

# ---- Auth.js v5 -------------------------------------------------------------
AUTH_SECRET=${b64(randomBytes(48))}
AUTH_GOOGLE_ID=<FILL:google-oauth-client-id (optional until OAuth client exists)>
AUTH_GOOGLE_SECRET=<FILL:google-oauth-client-secret (optional)>
CREDENTIALS_LOGIN_ENABLED=1

# ---- 2FA / account security -------------------------------------------------
TOTP_ENCRYPTION_KEY=${b64(randomBytes(32))}
WEBAUTHN_RP_ID=${domain}
WEBAUTHN_ORIGIN=https://${domain}
VAPID_PUBLIC_KEY=${vapid.publicKey}
VAPID_PRIVATE_KEY=${vapid.privateKey}
VAPID_SUBJECT=mailto:support@example.com

# ---- Email (security alerts, invite/set-password, OTP codes) ---------------
EMAIL_PROVIDER=<FILL:gmail-or-resend (unset = dormant)>
GMAIL_SMTP_USER=<FILL:optional>
GMAIL_SMTP_APP_PASSWORD=<FILL:optional>
RESEND_API_KEY=<FILL:optional>
RESEND_FROM_ADDRESS=<FILL:optional>
SECURITY_ALERT_FROM_EMAIL=<FILL:optional>
SECURITY_ALERT_TO_EMAIL=support@example.com

# ---- Redis (BullMQ queues, cron locks, rate limits) ------------------------
REDIS_URL=<FILL:server-redis-url (unset = worker heartbeat-dormant)>
REDIS_KEY_PREFIX=${slug}

# ---- Observability ----------------------------------------------------------
SENTRY_DSN=<FILL:optional>
NEXT_PUBLIC_SENTRY_DSN=<FILL:optional>
SENTRY_ENVIRONMENT=production
NEXT_PUBLIC_SENTRY_ENVIRONMENT=production

# ---- Orchestrator agent (DevJock transport) --------------------------------
DEVJOCK_BEARER_TOKEN=<FILL:devjock-bearer (password manager)>
DEVJOCK_PLATFORM_WORKSPACE_ID=<FILL:client-devjock-workspace-id>
DEVJOCK_ORCHESTRATOR_AGENT_ID=<FILL:orchestrator-agent-id (set after provisioning; blank = stub replies)>

# ---- Agent tools (/api/mcp) -------------------------------------------------
${bearerVar}=${randomBytes(48).toString('base64url').slice(0, 64)}
ENABLE_AGENT_WEB_FETCH=1
ENABLE_AGENT_WEB_SCREENSHOT=<FILL:1-if-screenshot-vendor-configured>
SCREENSHOT_API_BASE_URL=<FILL:optional>
SCREENSHOT_API_KEY=<FILL:optional>

# ---- Integration-credential vault (client_connections) ---------------------
CLIENT_CONNECTIONS_ENCRYPTION_KEY=${b64(randomBytes(32))}

# ---- Bot defense ------------------------------------------------------------
NEXT_PUBLIC_TURNSTILE_SITE_KEY=<FILL:optional>
TURNSTILE_SECRET_KEY=<FILL:optional>
`;

if (STDOUT) {
  process.stdout.write(lines);
} else {
  const outPath = resolve(OUT);
  if (!FORCE_IN_REPO && outPath.toLowerCase().startsWith(repoRoot.toLowerCase())) {
    console.error(
      `gen-env-production: refusing to write inside the repo (${repoRoot}). Pass a path outside the work tree (or --force-in-repo if you really mean it).`
    );
    process.exit(2);
  }
  if (existsSync(outPath)) {
    console.error(`gen-env-production: ${outPath} already exists — refusing to overwrite.`);
    process.exit(2);
  }
  writeFileSync(outPath, lines, 'utf8');
  console.log(`gen-env-production: wrote ${outPath}`);
  console.log('  -> Save the secrets in your password manager, fill the <FILL:...> values, ship to private_html/.env.production, then DELETE this file.');
}
