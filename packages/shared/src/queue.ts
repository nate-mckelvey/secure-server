/**
 * packages/shared/src/queue.ts
 *
 * BullMQ queues shared by the producers (apps/web admin actions, apps/scheduler
 * cron jobs) and the consumer (apps/worker). One source of truth for each
 * queue's name, connection config, job payload shape, retry policy and
 * idempotent jobId.
 *
 * The Redis connection + Queue handles are LAZY singletons keyed on
 * `process.env.REDIS_URL`. Callers MUST gate on `REDIS_URL` being set
 * BEFORE invoking — `getQueueConnection()` throws when unset, which keeps
 * the dormancy contract explicit: the producer side does
 *   if (process.env.REDIS_URL) { try { await enqueueX(...) } catch { ... } }
 * and the worker side does
 *   if (!process.env.REDIS_URL) { /* heartbeat dormant *\/ return; }
 *   const worker = new Worker(name, processJob, { connection: getQueueConnection() });
 *
 * BullMQ requires `maxRetriesPerRequest: null` on the IORedis connection
 * (per https://docs.bullmq.io/guide/connections#prerequisites) — otherwise
 * blocking command operations surface spurious
 * "Reached the max retries per request limit" errors.
 */

import { Queue } from 'bullmq';
import IORedis, { type Redis } from 'ioredis';

/**
 * Redis key-prefix namespacing for per-app Redis ACLs (e.g. Cloudways).
 *
 * Cloudways enables per-app Redis ACL by default (`is_redis_acl_enabled: true`
 * in /api/v1/server). The per-app user (e.g. `appuser123`) is restricted to
 * keys matching `~<sys_user>:*`. BullMQ's default `bull:*` keyspace is
 * rejected with `NOPERM`. The fix: set REDIS_KEY_PREFIX=<sys_user> in the
 * production env so all BullMQ Queue + Worker handles write under
 * `<sys_user>:bull:*` (ACL-compliant). Local dev + tests leave it unset so
 * BullMQ's default `bull:*` shape is preserved (legacy / portable behavior).
 *
 * PREFIX-DRIFT FOOTGUN: web + worker + scheduler all read REDIS_KEY_PREFIX
 * from process.env at boot. If one process is restarted with a different
 * value (or absent) while another is not, the result is a SILENT
 * split-brain: producer writes to one keyspace, worker reads from another.
 * The runbook's PM2 hard-reset of all 3 processes is the operational guard.
 *
 * See docs/runbooks/redis-url-provisioning.md for the full ACL contract.
 */

/**
 * Return the BullMQ `prefix` option value for all Queue + Worker handles.
 * When `process.env.REDIS_KEY_PREFIX` is set (prod Cloudways), returns
 * `${envPrefix}:bull` so keys are namespaced under the app's sys_user
 * (e.g. `appuser123:bull:gdpr-erasure:*`). When unset (local dev / CI),
 * returns the BullMQ default `bull` so behavior is unchanged.
 *
 * MUST be used by EVERY `new Queue(...)` and `new Worker(...)` call across
 * the codebase. Drift between producer and consumer prefix breaks BullMQ
 * silently (writes succeed in one keyspace; reads find nothing in the
 * other). The integration test harness at
 * apps/worker/test-utils/bullmq-harness.ts uses this helper too.
 *
 * Read from process.env inside the function (not at module load) so unit
 * tests can flip the env var between cases without re-importing the module.
 */
export function getBullPrefix(): string {
  const prefix = process.env.REDIS_KEY_PREFIX;
  return prefix ? `${prefix}:bull` : 'bull';
}

/**
 * S91 / P15-65f-admin-convert-and-gdpr — THIRD admin-triggered orchestrator
 * class clone over the canonical S90 close-cascade pattern. Regulated-data
 * cascade variant for GDPR Article 17 / CCPA §1798.105 erasure requests.
 *
 * Effects (up to 4 — gated on schema-column existence per S91 element (5)
 * defensive omission): cascade soft-delete chat_messages by author_user_id
 * (OMITTED at S91 — column missing) + cascade soft-delete agent_invocations
 * by user_id (OMITTED at S91 — column missing) + accelerate audit_log payload
 * redaction for the user's prior rows + send GDPR-completion email via Resend.
 *
 * PRE-CONDITION (enforced by Server Action): users.deletedAt IS NOT NULL.
 * The S89 soft-delete must have already run. GDPR full-erasure is the
 * secondary harder cascade beyond soft-delete.
 *
 * Idempotency: jobId = `gdpr-erasure:${userId}:${triggerTimestampMs}` —
 * deterministic from the Server Action inputs. Each effect is idempotent
 * on retry (audit_log WHERE redacted_at IS NULL filter; Resend tag-based
 * dedup).
 *
 * Recipient email is captured BEFORE the cascade runs and passed via the
 * job payload — step 3 redacts the email field on the user row before
 * step 4 fires, so loading the email at step 4 time would return NULL
 * (S91 pattern element 3: email-recipient-load-BEFORE-redaction).
 */
export const GDPR_ERASURE_QUEUE_NAME = 'gdpr-erasure';

export interface GdprEraseUserJobData {
  /** Subject user being erased. */
  userId: number;
  /**
   * The Server Action's erasure-request moment in ms. Embedded in the
   * deterministic jobId so a legitimate re-erasure (e.g. user un-soft-
   * deleted then re-soft-deleted then GDPR-erased again) generates a
   * distinct cascade run rather than colliding with the prior one.
   */
  triggerTimestampMs: number;
  /** Admin actor for audit trail. */
  actorUserId: number;
  /**
   * Email captured BEFORE the cascade runs. Passed to step 4 (send
   * completion email) because step 3 redacts the user's email from
   * audit_log payloads — loading the email at step 4 time would return
   * the redacted value.
   */
  confirmedSubjectEmail: string;
  /**
   * GDPR/CCPA regulatory basis recorded at the Server Action level. Stored
   * as a plain string here (validated against the ERASURE_REQUEST_SOURCES
   * enum in apps/web/app/admin/users/_lib/action-types.ts BEFORE enqueue).
   * Carried into per-effect audit_log payloads for forensic trail.
   */
  requestSource: string;
  /** Free-text reference describing the regulatory basis (>=4 chars trimmed). */
  requestReference: string;
}

let _connection: Redis | null = null;
let _gdprEraseUserQueue: Queue<GdprEraseUserJobData> | null = null;

/**
 * Returns the lazy singleton IORedis connection used by the delivery-dispatch
 * queue. Throws when `process.env.REDIS_URL` is unset — callers MUST gate.
 */
export function getQueueConnection(): Redis {
  if (_connection) return _connection;
  const url = process.env.REDIS_URL;
  if (!url) {
    throw new Error(
      '@client/shared/queue: REDIS_URL is not set. Callers must gate on ' +
        '`process.env.REDIS_URL` before invoking the queue helper.'
    );
  }
  _connection = new IORedis(url, { maxRetriesPerRequest: null });
  return _connection;
}

/**
 * Returns the lazy singleton BullMQ Queue handle for the GDPR full-erasure
 * orchestrator queue (S91). Reuses `getQueueConnection()`.
 */
export function getGdprEraseUserQueue(): Queue<GdprEraseUserJobData> {
  if (_gdprEraseUserQueue) return _gdprEraseUserQueue;
  _gdprEraseUserQueue = new Queue<GdprEraseUserJobData>(GDPR_ERASURE_QUEUE_NAME, {
    connection: getQueueConnection(),
    prefix: getBullPrefix(),
  });
  return _gdprEraseUserQueue;
}

export interface EnqueueGdprEraseUserOpts {
  userId: number;
  triggerTimestampMs: number;
  actorUserId: number;
  confirmedSubjectEmail: string;
  requestSource: string;
  requestReference: string;
}

/**
 * Build the deterministic idempotency key for a GDPR-erasure job. Pure +
 * exported so the Server Action can persist it in the synchronous audit_log
 * row BEFORE handing the job off to BullMQ.
 */
export function buildGdprEraseUserIdempotencyKey(opts: {
  userId: number;
  triggerTimestampMs: number;
}): string {
  return `${GDPR_ERASURE_QUEUE_NAME}:${opts.userId}:${opts.triggerTimestampMs}`;
}

// ===========================================================================
// S100 / P15-65f-admin-force-disable-2fa-plus-cleanup-cron — N=2 SCHEDULER-
// CRON-TRIGGERED ORCHESTRATOR CLASS CONSUMER.
//
// N=1 of the class: S69 brand-os-stale-sweep (apps/scheduler dispatcher that
// enqueues per-target BullMQ jobs — no audit cascade of its own).
// N=2 of the class: S100 cleanup-tokens (apps/scheduler dispatcher that
// enqueues ONE BullMQ job per cron tick; the WORKER handler runs 3 idempotent
// DELETE effects with the full S90 per-effect audit cascade + DLQ).
//
// This validates the class shape — "scheduler-cron-triggered" means the trigger
// is a time event (node-cron in apps/scheduler), the dispatcher is stateless,
// and the work lives in a BullMQ worker. The cleanup-tokens orchestrator is the
// FIRST scheduler-cron-triggered cascade-with-audit; brand-os-stale-sweep is a
// dispatcher-only consumer (no orchestrator cascade — it just enqueues per-
// target jobs to the brand-OS-validation worker which DOES have its own per-
// effect logic but is system-triggered class).
//
// Per-job lifecycle (3 idempotent DELETE effects in sequence):
//   (0) cleanup_expired_account_security_tokens — DELETE FROM
//       account_security_tokens WHERE redeemed_at IS NOT NULL AND
//       expires_at < NOW() - INTERVAL 90 DAY. Idempotent: re-run with no
//       new expired-redeemed rows affects 0 rows.
//   (1) cleanup_old_email_unsubscribe_tokens — DELETE FROM
//       email_unsubscribe_tokens WHERE expires_at < NOW() - INTERVAL 90 DAY.
//       Idempotent: re-run with no new expired rows affects 0 rows.
//   (2) cleanup_old_used_recovery_codes — DELETE FROM user_2fa_recovery_codes
//       WHERE used_at IS NOT NULL AND used_at < NOW() - INTERVAL 365 DAY.
//       Idempotent: re-run affects 0 rows.
//
// Retention windows codified per S100 Q-batch sign-off:
//   - 90 days  for redeemed account_security_tokens (matches S95
//              TOKEN_EXPIRY_DAYS for unsubscribe; typical compliance ask)
//   - 90 days  for expired email_unsubscribe_tokens (matches S95 sentinel)
//   - 365 days for used user_2fa_recovery_codes (forensic evidence of
//              code consumption — only audit trail for that event)
//
// Cron schedule: '30 2 * * *' America/New_York (daily at 02:30 ET). Matches
// the existing brand-os-stale-sweep cadence (02:00 ET Sunday) but offset by
// 30 min to spread DB load.
//
// Idempotency: jobId = `cleanup-tokens:tick:${triggerTimestampMs}` (3-segment
// shape — S117 hotfix; BullMQ validates colon-bearing jobIds must split into
// exactly 3 segments via `:`). The scheduler fires once per cron tick; the
// timestamp is the tick moment. Re-enqueuing within the same millisecond
// (extreme edge case) dedupes at BullMQ level.
//
// Worker concurrency: 1 (cleanup-tokens runs once per day so head-of-line
// blocking is impossible; the 3 effects total complete in well under 30s
// at any realistic table size).
//
// Per-job retry: 3 attempts with exponential backoff (1s → 5s → 25s); each
// DELETE is idempotent on retry. DLQ fires on final failure with admin
// notification email (S100 Q-batch sign-off: dead-letter only, NO per-effect
// email — Sentry CRITICAL + audit row sufficient for per-effect failures).
// ===========================================================================
export const CLEANUP_TOKENS_QUEUE_NAME = 'cleanup-tokens';

/** Retention window for redeemed account_security_tokens — S100 Q-batch sign-off. */
export const CLEANUP_TOKENS_ACCOUNT_SECURITY_RETENTION_DAYS = 90;
/** Retention window for expired email_unsubscribe_tokens — S100 Q-batch sign-off. */
export const CLEANUP_TOKENS_EMAIL_UNSUBSCRIBE_RETENTION_DAYS = 90;
/** Retention window for used user_2fa_recovery_codes — S100 Q-batch sign-off. */
export const CLEANUP_TOKENS_RECOVERY_CODES_RETENTION_DAYS = 365;
/**
 * Retention window for expired-unconsumed user_2fa_email_otp_secrets rows — S113
 * (1 day; codes already past their 10-min TTL only need short forensic retention).
 */
export const CLEANUP_TOKENS_EMAIL_OTP_EXPIRED_RETENTION_DAYS = 1;
/** Retention window for consumed user_2fa_email_otp_secrets rows — S113 (90d forensic). */
export const CLEANUP_TOKENS_EMAIL_OTP_CONSUMED_RETENTION_DAYS = 90;
/**
 * Retention window for expired client_unsubscribe_tokens — S125 (90d, matches
 * the email_unsubscribe_tokens window for parity). One-click client-digest
 * unsubscribe links expire 90d after issuance per
 * CLIENT_DIGEST_TOKEN_EXPIRY_DAYS; this retention cutoff sweeps the redeemed +
 * expired rows on the same daily cron tick that handles the 4 prior buckets.
 */
export const CLEANUP_TOKENS_CLIENT_UNSUBSCRIBE_RETENTION_DAYS = 90;

export interface CleanupTokensJobData {
  /**
   * Cron tick moment in ms. The scheduler dispatcher uses Date.now() when
   * the cron handler fires; the worker derives the cutoff dates from this
   * (NOT from worker-side Date.now()) so a worker delay does not shift
   * the retention window mid-tick.
   */
  triggerTimestampMs: number;
}

let _cleanupTokensQueue: Queue<CleanupTokensJobData> | null = null;

/**
 * Returns the lazy singleton BullMQ Queue handle for the cleanup-tokens
 * orchestrator queue (S100). Reuses `getQueueConnection()`.
 */
export function getCleanupTokensQueue(): Queue<CleanupTokensJobData> {
  if (_cleanupTokensQueue) return _cleanupTokensQueue;
  _cleanupTokensQueue = new Queue<CleanupTokensJobData>(CLEANUP_TOKENS_QUEUE_NAME, {
    connection: getQueueConnection(),
    prefix: getBullPrefix(),
  });
  return _cleanupTokensQueue;
}

export interface EnqueueCleanupTokensOpts {
  triggerTimestampMs: number;
}

/**
 * Build the deterministic idempotency key for a cleanup-tokens job. Pure +
 * exported so the scheduler dispatcher can persist it in the cron-run log
 * BEFORE handing the job off to BullMQ.
 *
 * S117 HOTFIX — BullMQ validates the `jobId` shape at `queue.add` time
 * (`Job.validateOptions`): a `jobId` containing `:` MUST split into exactly
 * 3 segments. The prior 2-segment form (`cleanup-tokens:<ts>`) was rejected
 * the moment a real Redis was reachable — surfaced by S117 BullMQ-routed
 * integration tests but never hit in prod because REDIS_URL is still
 * dormant (`carry-NEW-S103`). The 3-segment form (`cleanup-tokens:tick:<ts>`)
 * keeps the queue-name prefix + adds a constant `tick` segment to satisfy
 * BullMQ's validation. The 4 admin-triggered orchestrators are unaffected
 * because their idempotency keys already use 3 segments
 * (`<queue>:<targetId>:<ts>`).
 */
export function buildCleanupTokensIdempotencyKey(opts: { triggerTimestampMs: number }): string {
  return `${CLEANUP_TOKENS_QUEUE_NAME}:tick:${opts.triggerTimestampMs}`;
}

/** Per-job retry budget — mirrors S90 close-cascade. */
export const CLEANUP_TOKENS_RETRY_ATTEMPTS = 3;
export const CLEANUP_TOKENS_RETRY_BACKOFF_MS = 1000;

/**
 * Enqueue a cleanup-tokens orchestrator job. Called from the apps/scheduler
 * node-cron handler at the daily 02:30 ET tick.
 *
 * Callers MUST gate on `process.env.REDIS_URL` being set. The scheduler-side
 * dispatcher wraps this in a try/catch so a Redis-side failure on the cleanup
 * cron doesn't abort the scheduler process — the next tick re-tries cleanly
 * (the rows that didn't get cleaned this tick get cleaned tomorrow).
 *
 * Returns the BullMQ jobId.
 */
export async function enqueueCleanupTokens(opts: EnqueueCleanupTokensOpts): Promise<string> {
  const queue = getCleanupTokensQueue();
  const jobId = buildCleanupTokensIdempotencyKey({
    triggerTimestampMs: opts.triggerTimestampMs,
  });
  await queue.add(
    CLEANUP_TOKENS_QUEUE_NAME,
    { triggerTimestampMs: opts.triggerTimestampMs },
    {
      jobId,
      attempts: CLEANUP_TOKENS_RETRY_ATTEMPTS,
      backoff: {
        type: 'exponential',
        delay: CLEANUP_TOKENS_RETRY_BACKOFF_MS,
      },
    }
  );
  return jobId;
}

/** Per-job retry budget — mirrors S90 close-cascade. */
export const GDPR_ERASURE_RETRY_ATTEMPTS = 3;
export const GDPR_ERASURE_RETRY_BACKOFF_MS = 1000;

/**
 * Enqueue a GDPR full-erasure orchestrator job for a user that just had its
 * erasure request recorded synchronously by the admin Server Action.
 *
 * Idempotent at the BullMQ level via deterministic jobId built by
 * `buildGdprEraseUserIdempotencyKey({userId, triggerTimestampMs})`. Per-job
 * retry: 3 attempts with exponential backoff (1s → 5s → 25s). Each effect
 * is idempotent on retry.
 *
 * Callers MUST gate on `process.env.REDIS_URL` being set + MUST verify the
 * user is already soft-deleted (users.deletedAt IS NOT NULL) BEFORE enqueue
 * — see S91 pattern element (2) pre-condition validation.
 *
 * Returns the BullMQ jobId for the Server Action to surface to the admin UI.
 */
export async function enqueueGdprEraseUser(opts: EnqueueGdprEraseUserOpts): Promise<string> {
  const queue = getGdprEraseUserQueue();
  const jobId = buildGdprEraseUserIdempotencyKey({
    userId: opts.userId,
    triggerTimestampMs: opts.triggerTimestampMs,
  });
  await queue.add(
    GDPR_ERASURE_QUEUE_NAME,
    {
      userId: opts.userId,
      triggerTimestampMs: opts.triggerTimestampMs,
      actorUserId: opts.actorUserId,
      confirmedSubjectEmail: opts.confirmedSubjectEmail,
      requestSource: opts.requestSource,
      requestReference: opts.requestReference,
    },
    {
      jobId,
      attempts: GDPR_ERASURE_RETRY_ATTEMPTS,
      backoff: {
        type: 'exponential',
        delay: GDPR_ERASURE_RETRY_BACKOFF_MS,
      },
    }
  );
  return jobId;
}

/**
 * Close every lazily-instantiated queue handle + the shared connection. Used in
 * test afterAll and graceful shutdown. No-op for handles never instantiated.
 */
export async function closeAllQueues(): Promise<void> {
  const queues = [_gdprEraseUserQueue, _cleanupTokensQueue];
  const connection = _connection;
  __resetQueueSingletonsForTests();
  for (const queue of queues) {
    if (queue) await queue.close();
  }
  if (connection) await connection.quit();
}

/**
 * Test-only reset hook. Clears the lazy singletons WITHOUT closing them —
 * useful for unit tests that mock `bullmq` + `ioredis` constructors and need
 * the next call to `getQueueConnection()` to invoke the constructor again.
 *
 * Production callers should use `closeAllQueues` (graceful) or let process
 * exit handle it.
 */
export function __resetQueueSingletonsForTests(): void {
  _gdprEraseUserQueue = null;
  _cleanupTokensQueue = null;
  _connection = null;
}

/**
 * Canonical enumeration of the BullMQ orchestrator queue names — exactly the
 * queues apps/worker consumes. The /admin/queues observability
 * surface iterates this array to read per-queue state via the BullMQ admin
 * API, so a new queue MUST be appended here.
 */
export const ORCHESTRATOR_QUEUE_NAMES = [
  GDPR_ERASURE_QUEUE_NAME,
  CLEANUP_TOKENS_QUEUE_NAME,
] as const;
export type OrchestratorQueueName = (typeof ORCHESTRATOR_QUEUE_NAMES)[number];
