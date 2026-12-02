/**
 * apps/worker/test-utils/worker-job-harness.ts
 *
 * S111 — Worker job integration-test harness for
 * `apps/worker/src/**\/*.integration.test.ts` files.
 *
 * Thin re-export of the shared `setupIntegrationTestDb` primitive from
 * `@client/db` (which provisions a per-file throwaway MySQL DB, applies
 * migrations, sets DATABASE_URL, and resets the @client/db lazy singleton).
 *
 * Worker test pattern — DIRECT-INVOKE THE PROCESSOR:
 *
 * The orchestrator processors (gdpr-erasure, cleanup-tokens) are designed for
 * direct-invoke unit testing (see the comment block at
 * `apps/worker/src/orchestrators/gdpr-erasure.ts`). They take
 * plain `{...JobData, jobId?, attemptNumber?}` options and return a
 * `Promise<...JobResult>`. No fake BullMQ Job object is needed — the
 * processor never reads `.data`/`.attemptsMade` off a Job, only the
 * options object the caller passes in.
 *
 * Pattern shape (each *.integration.test.ts file):
 *
 *   import { setupIntegrationTestDb } from '@client/db';
 *   // (or via this thin re-export: `from '../../test-utils/worker-job-harness'`)
 *
 *   let harness: Awaited<ReturnType<typeof setupIntegrationTestDb>>;
 *
 *   beforeAll(async () => {
 *     harness = await setupIntegrationTestDb('gdpr-erasure-processor');
 *   });
 *
 *   afterAll(async () => {
 *     await harness.cleanup();
 *   });
 *
 *   it('happy path writes all per-effect audit rows + the completion row', async () => {
 *     // fixture setup via harness.conn (raw mysql2): insert the rows the
 *     // processor reads
 *     const userId = await insertSyntheticUser(harness.conn, {...});
 *     // mock framework boundaries (sentry/node, sendXxxEmail helpers)
 *     // dynamic-import the processor
 *     const { processGdprEraseUserJob } = await import(
 *       '../orchestrators/gdpr-erasure'
 *     );
 *     const result = await processGdprEraseUserJob({ userId, ... });
 *     // SELECT-and-assert via harness.conn: audit_log rows, users, etc.
 *   });
 *
 * vi.mock surface for worker integration tests:
 *
 *   MOCK (framework boundaries):
 *     - @sentry/node       (captureException / addBreadcrumb = no-op spies)
 *     - The orchestrator's `./_lib/send-*-email` helper file (mocks the
 *       Resend SDK call; returns a synthetic providerMessageId)
 *
 *   REAL:
 *     - @client/db          (real DB writes against throwaway DB)
 *     - @client/shared      (logger / adminScopedQuery + the worker's
 *                           own `buildXxxIdempotencyKey` pure helpers)
 *
 * DIRECT-INVOKE COMPLEMENTS BULLMQ HARNESS:
 *
 * Direct-invoke testing of worker processors skips the BullMQ wrapper
 * (retries, dead-letter, concurrency, jobId-dedup-at-queue-level). This
 * is canonical for unit-shaped integration tests of the per-effect cascade
 * shape because (a) BullMQ itself is well-tested upstream + (b) the
 * orchestrator handlers are designed for idempotent retry (per-effect
 * WHERE filters are status-terminal; Resend dedupes by idempotencyKey).
 * Queue infrastructure shape (retry policy, attempts counter, dead-letter
 * routing) is covered separately by the S115 BullMQ harness at
 * `apps/worker/test-utils/bullmq-harness.ts` (ACTIVATED at S117; all 7
 * orchestrator queues have full A+B+C+D coverage via
 * `*.bullmq.integration.test.ts` siblings to the direct-invoke tests).
 *
 * Test split (both files coexist per queue):
 *   - `<queue>.integration.test.ts` — direct-invoke, per-effect cascade
 *     shape (this harness)
 *   - `<queue>.bullmq.integration.test.ts` — BullMQ wrapper, A+B+C+D
 *     invariants (the bullmq-harness)
 *
 * Codified S111 — DIRECT-INVOKE-PROCESSOR-vs-PROD-RUNTIME-DRIFT footgun.
 * The BullMQ harness closes the drift surface; direct-invoke remains
 * canonical for cascade-shape coverage.
 */

export { setupIntegrationTestDb, type IntegrationTestDb } from '@client/db';

/**
 * S115 — re-export the canonical fixture-builders from @client/db so
 * apps/worker integration tests have a single-import surface alongside
 * setupIntegrationTestDb. Builders are shared with apps/web (see
 * packages/db/src/test-utils/fixture-builders.ts).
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
