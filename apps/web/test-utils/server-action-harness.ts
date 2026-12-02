/**
 * apps/web/test-utils/server-action-harness.ts
 *
 * S111 — Server Action integration-test harness for
 * `apps/web/app/**\/*.integration.test.ts` files.
 *
 * Thin re-export of the shared `setupIntegrationTestDb` primitive from
 * `@client/db/test-utils/setup-integration-test-db` (which provisions a
 * per-file throwaway MySQL DB, applies migrations, sets DATABASE_URL,
 * and resets the @client/db lazy singleton) plus a small set of
 * Server-Action-canonical fixture helpers.
 *
 * The fixture helpers (insertSyntheticFounder, insertSyntheticClient,
 * insertSyntheticUser) mirror the patterns from
 * packages/db/src/cross-tenant.integration.test.ts. They're the
 * minimum-viable set for the S111 Wave 4 Server Action tests:
 *   - admin users actions                 (needs founder + user)
 *   - triggerGdprEraseAction              (needs founder + soft-deleted user)
 *   - verifyTwoFactorEnrollmentAction     (needs user)
 *
 * Pattern shape (each *.integration.test.ts file):
 *
 *   import {
 *     setupIntegrationTestDb,
 *     insertSyntheticFounder,
 *     insertSyntheticClient,
 *   } from '@/test-utils/server-action-harness';
 *
 *   let harness: Awaited<ReturnType<typeof setupIntegrationTestDb>>;
 *
 *   beforeAll(async () => {
 *     harness = await setupIntegrationTestDb('admin-clients-close');
 *   });
 *
 *   afterAll(async () => {
 *     await harness.cleanup();
 *   });
 *
 *   it('writes audit_log + flips status', async () => {
 *     const founder = await insertSyntheticFounder(harness.conn);
 *     const client = await insertSyntheticClient(harness.conn, { name: 'TestCo' });
 *     // ... vi.mock framework boundaries, dynamic-import action, invoke,
 *     //     SELECT-and-assert via harness.conn
 *   });
 *
 * vi.mock surface for Server Action integration tests:
 *
 *   MOCK (framework boundaries):
 *     - next/headers       (no signed-in request context)
 *     - next/cache         (revalidatePath / revalidateTag = no-op)
 *     - @sentry/nextjs     (captureException / addBreadcrumb = no-op spies)
 *     - @/lib/auth-helpers (requireFounder / requireSignedInUser return
 *                           synthetic user objects matching DB row state)
 *
 *   REAL (we want them to write to / read from the throwaway DB):
 *     - @client/db          (the point — real DB writes via the lazy pool
 *                           that was reset to point at the throwaway DB)
 *     - @client/shared      (logger / adminScopedQuery / tenantScopedQuery
 *                           plus the buildXxxIdempotencyKey pure helpers)
 *     - @/lib/audit-log    (writes audit_log via @client/db)
 *
 *   CONTEXT-DEPENDENT (mock or real per-test):
 *     - @client/shared.enqueueXxx (mocked when testing the worker-dormant
 *                                 fallback OR the cascade-enqueue-success
 *                                 audit-row path; not needed when REDIS_URL
 *                                 is unset since the action checks first
 *                                 and short-circuits)
 *     - @/lib/rate-limit/*       (mocked to skip per-key Redis-backed gating)
 */

export { setupIntegrationTestDb, type IntegrationTestDb } from '@client/db';

/**
 * S115 — re-export the canonical fixture-builders from @client/db so
 * apps/web Server Action integration tests have a single-import surface
 * (alongside the tenant-scoped builders below that stay app-local).
 *
 * The full builder set lives at packages/db/src/test-utils/fixture-builders.ts
 * with inline JSDoc per builder + encoded S114 hotfix lessons.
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
  assertNoUnusedRecoveryCodes,
  assertTruncatedIp,
} from '@client/db';

import type { IntegrationTestDbConnection as Connection } from '@client/db';

interface InsertResult {
  insertId: number;
}

/**
 * Insert a synthetic admin user (role='founder') so requireFounder mock
 * returns can be backed by a real row. Returns id + email + name for the
 * test to set up the mock return value.
 */
export async function insertSyntheticFounder(
  conn: Connection,
  opts: { email?: string; name?: string } = {}
): Promise<{ id: number; email: string; name: string }> {
  const email = opts.email ?? `founder-${Date.now()}@s111-test.local`;
  const name = opts.name ?? 'Test Founder';
  const [result] = (await conn.execute(
    `INSERT INTO users (email, name, role, email_verified, created_at, updated_at)
     VALUES (?, ?, 'founder', NOW(3), NOW(3), NOW(3))`,
    [email, name]
  )) as unknown as [InsertResult, unknown];
  return { id: result.insertId, email, name };
}

/**
 * Insert a synthetic user (role='client_user' by default). Supports a
 * soft-deleted variant for tests that exercise pre-condition checks on
 * users.deletedAt (e.g. triggerGdprEraseAction).
 */
export async function insertSyntheticUser(
  conn: Connection,
  opts: {
    email?: string;
    name?: string;
    role?: 'client_user' | 'founder';
    softDeleted?: boolean;
  } = {}
): Promise<{ id: number; email: string; name: string }> {
  const email =
    opts.email ?? `user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@s111-test.local`;
  const name = opts.name ?? 'Test User';
  const role = opts.role ?? 'client_user';
  const columns = opts.softDeleted
    ? '(email, name, role, email_verified, created_at, updated_at, deleted_at)'
    : '(email, name, role, email_verified, created_at, updated_at)';
  const values = opts.softDeleted
    ? '(?, ?, ?, NOW(3), NOW(3), NOW(3), NOW(3))'
    : '(?, ?, ?, NOW(3), NOW(3), NOW(3))';
  const [result] = (await conn.execute(`INSERT INTO users ${columns} VALUES ${values}`, [
    email,
    name,
    role,
  ])) as unknown as [InsertResult, unknown];
  return { id: result.insertId, email, name };
}

/**
 * Insert a synthetic clients row in the requested status. Returns the
 * new client id (which IS the tenant_id for the [TR] tenant-root scope).
 */
export async function insertSyntheticClient(
  conn: Connection,
  opts: {
    name?: string;
    status?: 'active' | 'suspended' | 'closed';
    primaryContactEmail?: string;
  } = {}
): Promise<{ id: number; name: string }> {
  const name = opts.name ?? `Test Client ${Date.now()}`;
  const status = opts.status ?? 'active';
  const email = opts.primaryContactEmail ?? `client-${Date.now()}@s111-test.local`;
  const [result] = (await conn.execute(
    `INSERT INTO clients (name, primary_contact_email, status, created_at, updated_at)
     VALUES (?, ?, ?, NOW(3), NOW(3))`,
    [name, email, status]
  )) as unknown as [InsertResult, unknown];
  return { id: result.insertId, name };
}
