/**
 * @client/db — barrel export
 *
 * Drizzle client + schema entry point.
 *
 * Schema files live in `./schema/` and use `@TenantScoped` JSDoc
 * annotations that the build-scoped-tables.ts script reads to produce
 * scoped-tables.json.
 *
 * Pool + drizzle-instance initialization is LAZY — the pool is created
 * AND drizzle() is called only on the first method-access through the
 * exported `db` proxy. Next.js's `next build` page-data collection step
 * evaluates route modules without runtime env vars set; any top-level
 * env-touching code (or top-level drizzle() that inspects the pool) would
 * crash the build. Build-time imports get the Proxy without ever
 * triggering `mysql.createPool`; runtime callers see identical behavior.
 */

import 'dotenv/config';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';

import * as schemaModule from './schema';

let _db: ReturnType<typeof drizzle> | null = null;

function getDb(): ReturnType<typeof drizzle> {
  if (_db) return _db;

  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      '@client/db: DATABASE_URL is not set. ' +
        'Copy bootstrap/.env.example to .env.local and set DATABASE_URL.'
    );
  }

  const POOL_SIZE = parseInt(process.env.DATABASE_POOL_SIZE_WEB ?? '10', 10);

  // Pin the connection timezone + charset explicitly:
  //   - `timezone: 'Z'` makes mysql2 parse every DATETIME/TIMESTAMP column
  //     (read as `mode:'date'` JS Date) AS UTC and serialize JS Dates AS
  //     UTC, regardless of the host process TZ. The DB stores UTC.
  //     Override via DATABASE_TIMEZONE for an instant, code-free revert.
  //   - `charset: 'utf8mb4'` guarantees the connection negotiates the
  //     4-byte charset so emoji / non-BMP characters round-trip without
  //     truncation — independent of any charset param on DATABASE_URL.
  const pool = mysql.createPool({
    uri: url,
    connectionLimit: POOL_SIZE,
    timezone: process.env.DATABASE_TIMEZONE || 'Z',
    charset: 'utf8mb4',
    // Per security-baseline.md §4 — server-side prepared statements
    enableKeepAlive: true,
    keepAliveInitialDelay: 30_000,
    // Reasonable defaults for a small-tenant product; revisit at scale
    waitForConnections: true,
    queueLimit: 0,
  });

  _db = drizzle(pool, {
    // Pass schema later if relational queries are needed
    // schema,
  });

  return _db;
}

/**
 * Lazy escape hatch — returns the real `MySqlDatabase` instance, not the
 * Proxy. Required by callers that brand-check the Drizzle handle, e.g.
 * `@auth/drizzle-adapter`'s `is(db, MySqlDatabase)` at adapter construction.
 * The Proxy below intentionally binds methods (to preserve `this` on chained
 * query builders), and that binding breaks the constructor-walk inside
 * drizzle-orm's `is()` brand check.
 *
 * Callers MUST invoke this at request time, not at module load — the lazy
 * pool-init contract from this file's header still applies. App code should
 * keep using the `db` Proxy export below; this is a narrow back-door for
 * library integrations that need the real instance.
 */
export function getRawDb(): ReturnType<typeof drizzle> {
  return getDb();
}

// Forward every property/method access to the lazily-resolved Drizzle
// instance. `next build` page-data collection holds the Proxy reference
// without invoking any method, so env reads + pool creation never happen
// during build. Methods returned by the proxy are pre-bound to the
// underlying instance to preserve `this` for chained query builders
// (db.insert(...).values(...) etc.).
export const db = new Proxy({} as ReturnType<typeof drizzle>, {
  get(_target, prop, receiver) {
    const target = getDb() as unknown as object;
    const value = Reflect.get(target, prop, receiver);
    return typeof value === 'function'
      ? (value as (...args: unknown[]) => unknown).bind(target)
      : value;
  },
});

/**
 * Test-only harness re-export. Lives in the barrel so apps can
 * `import { setupIntegrationTestDb } from '@client/db'` without needing
 * subpath-import resolution.
 */
export {
  setupIntegrationTestDb,
  type IntegrationTestDb,
  type Connection as IntegrationTestDbConnection,
} from './test-utils/setup-integration-test-db';

/**
 * Test-only fixture-builders re-export. Integration tests consume identical
 * seed shapes for the high-frequency auth/2FA tables.
 */
export {
  TEST_TOTP_ENCRYPTION_KEY,
  TEST_TOTP_SECRET_BYTES,
  insertSyntheticTotpEnrollment,
  insertSyntheticRecoveryCodes,
  insertSyntheticRecoveryCode,
  insertSyntheticWebauthnCredential,
  insertSyntheticTrustedDevice,
  insertSyntheticPushSubscription,
  insertSyntheticEmailOtpSecret,
  insertSyntheticAccountSecurityToken,
  insertSyntheticAuditLogRow,
  seedBareLoginUser,
  assertNoUnusedRecoveryCodes,
  assertTruncatedIp,
  type AccountSecurityTokenKindExtended,
  type InsertSyntheticTotpEnrollmentOpts,
  type InsertSyntheticTotpEnrollmentResult,
  type InsertSyntheticRecoveryCodesOpts,
  type InsertSyntheticRecoveryCodesResult,
  type InsertSyntheticRecoveryCodeOpts,
  type InsertSyntheticWebauthnCredentialOpts,
  type InsertSyntheticTrustedDeviceOpts,
  type InsertSyntheticPushSubscriptionOpts,
  type InsertSyntheticEmailOtpSecretOpts,
  type InsertSyntheticEmailOtpSecretResult,
  type InsertSyntheticAccountSecurityTokenOpts,
  type InsertSyntheticAccountSecurityTokenResult,
  type InsertSyntheticAuditLogRowOpts,
  type SeedBareLoginUserOpts,
  type SeedBareLoginUserResult,
} from './test-utils/fixture-builders';

/**
 * Test-only reset hook. Clears the lazy `_db` singleton so the next call
 * to a `db` Proxy method re-reads `process.env.DATABASE_URL` and re-creates
 * the pool. Required by server-action integration tests in singleFork
 * vitest mode — each test file provisions its own throwaway MySQL database,
 * sets DATABASE_URL to that database's URL in beforeAll, and calls this
 * hook so the subsequent action invocations connect to the file's own DB
 * rather than the first-imported file's stale pool.
 *
 * Production callers MUST NOT invoke this — the singleton is load-bearing
 * for connection-pool efficiency.
 */
export function __resetDbForTests(): void {
  _db = null;
}

export const schema = schemaModule;

// Flat re-export of table modules so consumers can do
//   import { agentInvocations, type SecurityEventSeverity } from '@client/db';
// without going through the `schema` namespace.
export * from './schema';

// Client Connections substrate: per-(client,provider) encrypted-token vault,
// @TenantScoped client. This is where integration credentials
// (e.g. QuickBooks) live encrypted at rest.
export * from './client-connections';

// R3 — two-person approval queue: the writeable helper for creating HELD
// actions (producers propose; humans decide at /admin/approvals).
export * from './pending-actions';

// Account-security token lifecycle helper backing
// /account/security/confirm?token=<plaintext>.
export * from './account-security-tokens';

// User 2FA TOTP secret lifecycle helper (AES-256-GCM encrypted at rest).
export * from './user-2fa-secrets';

// User 2FA recovery-codes lifecycle helper (SHA-256 hash-at-rest).
export * from './user-2fa-recovery-codes';

// WebAuthn credentials lifecycle helper (hardware-key 2FA).
export * from './user-2fa-webauthn-credentials';

// Schema-adjacent helper-builder factory (canonical PK-keyed CRUD surfaces).
export * from './helper-builder';

// Trusted-device lifecycle helper (30-day 2FA friction reduction).
export * from './user-trusted-devices';

// Web Push subscription lifecycle helper (browser-notification 2FA).
export * from './user-2fa-push-subscriptions';

// Email-OTP code lifecycle helper (email one-time-code 2FA).
export * from './user-2fa-email-otp-secrets';

// user_credentials persistence for the Credentials-provider sign-in path
// (CREDENTIALS_LOGIN_ENABLED).
export * from './user-credentials';

// The agent_invocations cost ledger writer.
export * from './agent-invocations';

// Governed web-fetch guards (SSRF core in @client/shared; rate limits +
// agent_web_fetches audit rows here). Used by the MCP web tools.
export * from './web-fetch-guards';

// Builder MCP C2 — runtime overrides for the code-defined crons.
export * from './cron-overrides';

// Phase D3 — signed-off workflow promotions.
export * from './workflow-releases';

// Phase D4 — workflow feedback + review queue.
export * from './workflow-feedback';

// Re-export common Drizzle helpers so callers can do
//   import { eq, and, db } from '@client/db';
export {
  eq,
  ne,
  and,
  or,
  sql,
  gt,
  gte,
  lt,
  lte,
  isNull,
  isNotNull,
  like,
  inArray,
  notInArray,
  asc,
  desc,
  count,
} from 'drizzle-orm';
