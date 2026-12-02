/**
 * apps/worker/src/orchestrators/cleanup-tokens.integration.test.ts
 *
 * Integration test for the 4-effect cleanup-tokens cron orchestrator.
 * Direct-invokes processCleanupTokensJob (worker-job-harness precedent).
 *
 * Seeds rows in the buckets the cron sweeps, then asserts:
 *   (a) Step 0 (cleanup_expired_account_security_tokens) — redeemed rows past
 *       90d cutoff deleted; unredeemed past cutoff kept (forensic preservation);
 *       redeemed within window kept.
 *   (b) Step 1 (cleanup_old_used_recovery_codes) — used rows past 365d cutoff
 *       deleted; unused rows kept; used rows within window kept.
 *   (c) Step 2 (cleanup_old_email_otp_codes) — two-bucket sweep:
 *       expired-unconsumed rows past 1d cutoff deleted + consumed rows past
 *       90d cutoff deleted; rows in either active window kept.
 *
 * Asserts the audit-log shape:
 *   - 3 per-effect .ok rows + 1 .completed row
 *   - Step 2 .ok payload carries extraAuditPayload (deletedExpiredRows +
 *     deletedConsumedRows breakdown)
 *   - .completed payload has totalSteps=3 + perStepOutcomes array with the
 *     per-bucket breakdown spread into the Step 2 entry
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

import {
  setupIntegrationTestDb,
  insertSyntheticAccountSecurityToken,
  insertSyntheticRecoveryCode,
  insertSyntheticEmailOtpSecret,
} from '../../test-utils/worker-job-harness';
import type { IntegrationTestDb } from '../../test-utils/worker-job-harness';

const mocks = vi.hoisted(() => ({
  sentryCaptureException: vi.fn(),
  sentryAddBreadcrumb: vi.fn(),
}));

vi.mock('@sentry/node', () => ({
  captureException: (...args: unknown[]) => mocks.sentryCaptureException(...args),
  addBreadcrumb: (...args: unknown[]) => mocks.sentryAddBreadcrumb(...args),
}));

let harness: IntegrationTestDb;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MS_PER_HOUR = 60 * 60 * 1000;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('cleanup-tokens-processor');
});

afterAll(async () => {
  await harness.cleanup();
});

beforeEach(() => {
  vi.clearAllMocks();
});

interface InsertResult {
  insertId: number;
}

async function insertUser(): Promise<number> {
  const [r] = (await harness.conn.execute(
    `INSERT INTO users (email, name, role, email_verified, created_at, updated_at)
     VALUES (?, 'Cleanup User', 'client_user', NOW(3), NOW(3), NOW(3))`,
    [`cleanup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@s114.local`]
  )) as unknown as [InsertResult, unknown];
  return r.insertId;
}

async function insertAcctSecToken(opts: {
  userId: number;
  expiresAt: Date;
  redeemedAt: Date | null;
}): Promise<number> {
  const r = await insertSyntheticAccountSecurityToken(harness.conn, {
    userId: opts.userId,
    kind: 'self_service_force_reauth',
    expiresAt: opts.expiresAt,
    redeemedAt: opts.redeemedAt,
  });
  return r.tokenId;
}

async function insertRecoveryCode(opts: { userId: number; usedAt: Date | null }): Promise<number> {
  const r = await insertSyntheticRecoveryCode(harness.conn, {
    userId: opts.userId,
    usedAt: opts.usedAt,
  });
  return r.codeId;
}

async function insertEmailOtpSecret(opts: {
  userId: number;
  expiresAt: Date;
  consumedAt: Date | null;
}): Promise<number> {
  const r = await insertSyntheticEmailOtpSecret(harness.conn, {
    userId: opts.userId,
    userEmail: 'cleanup@s114.local',
    expiresAt: opts.expiresAt,
    consumedAt: opts.consumedAt,
  });
  return r.secretId;
}

describe('processCleanupTokensJob — integration', () => {
  it('happy path runs all 3 effects with per-bucket retention semantics + emits 4 audit rows', async () => {
    const userId = await insertUser();

    const triggerTimestampMs = Date.now();

    // -----------------------------------------------------------------------
    // Step 0 — account_security_tokens (90d retention; redeemed+expired only)
    // -----------------------------------------------------------------------
    // Sweep target: redeemed + expired past 90d cutoff.
    const sweepableTokenId = await insertAcctSecToken({
      userId,
      expiresAt: new Date(triggerTimestampMs - 100 * MS_PER_DAY),
      redeemedAt: new Date(triggerTimestampMs - 100 * MS_PER_DAY),
    });
    // Forensic-preserved: unredeemed past cutoff (kept).
    const unredeemedExpiredTokenId = await insertAcctSecToken({
      userId,
      expiresAt: new Date(triggerTimestampMs - 100 * MS_PER_DAY),
      redeemedAt: null,
    });
    // In-window: redeemed but recent (kept).
    const recentRedeemedTokenId = await insertAcctSecToken({
      userId,
      expiresAt: new Date(triggerTimestampMs - 1 * MS_PER_DAY),
      redeemedAt: new Date(triggerTimestampMs - 1 * MS_PER_DAY),
    });

    // -----------------------------------------------------------------------
    // Step 1 — user_2fa_recovery_codes (365d retention; used+old only)
    // -----------------------------------------------------------------------
    const sweepableCodeId = await insertRecoveryCode({
      userId,
      usedAt: new Date(triggerTimestampMs - 400 * MS_PER_DAY),
    });
    // Forensic-preserved: unused codes (kept regardless of age).
    const unusedCodeId = await insertRecoveryCode({ userId, usedAt: null });
    // In-window: used but recent (kept).
    const recentUsedCodeId = await insertRecoveryCode({
      userId,
      usedAt: new Date(triggerTimestampMs - 30 * MS_PER_DAY),
    });

    // -----------------------------------------------------------------------
    // Step 2 — user_2fa_email_otp_secrets (two-bucket sweep)
    //   Expired-unconsumed past 1d  → deleted
    //   Consumed past 90d            → deleted
    //   Anything else                → kept
    // -----------------------------------------------------------------------
    const sweepableExpiredOtpId = await insertEmailOtpSecret({
      userId,
      expiresAt: new Date(triggerTimestampMs - 2 * MS_PER_DAY),
      consumedAt: null,
    });
    const sweepableConsumedOtpId = await insertEmailOtpSecret({
      userId,
      expiresAt: new Date(triggerTimestampMs - 100 * MS_PER_DAY),
      consumedAt: new Date(triggerTimestampMs - 95 * MS_PER_DAY),
    });
    // Active-window: fresh unconsumed (kept — within 1d).
    const freshUnconsumedOtpId = await insertEmailOtpSecret({
      userId,
      expiresAt: new Date(triggerTimestampMs + 8 * MS_PER_HOUR),
      consumedAt: null,
    });
    // In-window consumed (kept — within 90d).
    const recentConsumedOtpId = await insertEmailOtpSecret({
      userId,
      expiresAt: new Date(triggerTimestampMs - 30 * MS_PER_DAY),
      consumedAt: new Date(triggerTimestampMs - 30 * MS_PER_DAY),
    });

    const { processCleanupTokensJob } = await import('./cleanup-tokens');

    const result = await processCleanupTokensJob({
      triggerTimestampMs,
      attemptNumber: 1,
    });

    expect(result.idempotencyKey).toBe(`cleanup-tokens:tick:${triggerTimestampMs}`);
    expect(result.perStepOutcomes.length).toBe(3);
    expect(result.perStepOutcomes.map((s) => s.effectName)).toEqual([
      'cleanup_expired_account_security_tokens',
      'cleanup_old_used_recovery_codes',
      'cleanup_old_email_otp_codes',
    ]);

    // ----- Step 0 effect: account_security_tokens -----
    const [sweepableTokenRows] = (await harness.conn.execute(
      `SELECT id FROM account_security_tokens WHERE id = ?`,
      [sweepableTokenId]
    )) as [Array<{ id: number }>, unknown];
    expect(sweepableTokenRows.length).toBe(0);
    const [unredeemedTokenRows] = (await harness.conn.execute(
      `SELECT id FROM account_security_tokens WHERE id = ?`,
      [unredeemedExpiredTokenId]
    )) as [Array<{ id: number }>, unknown];
    expect(unredeemedTokenRows.length).toBe(1);
    const [recentTokenRows] = (await harness.conn.execute(
      `SELECT id FROM account_security_tokens WHERE id = ?`,
      [recentRedeemedTokenId]
    )) as [Array<{ id: number }>, unknown];
    expect(recentTokenRows.length).toBe(1);

    // ----- Step 1 effect: recovery_codes -----
    const [sweepableCodeRows] = (await harness.conn.execute(
      `SELECT id FROM user_2fa_recovery_codes WHERE id = ?`,
      [sweepableCodeId]
    )) as [Array<{ id: number }>, unknown];
    expect(sweepableCodeRows.length).toBe(0);
    const [unusedCodeRows] = (await harness.conn.execute(
      `SELECT id FROM user_2fa_recovery_codes WHERE id = ?`,
      [unusedCodeId]
    )) as [Array<{ id: number }>, unknown];
    expect(unusedCodeRows.length).toBe(1);
    const [recentUsedCodeRows] = (await harness.conn.execute(
      `SELECT id FROM user_2fa_recovery_codes WHERE id = ?`,
      [recentUsedCodeId]
    )) as [Array<{ id: number }>, unknown];
    expect(recentUsedCodeRows.length).toBe(1);

    // ----- Step 2 effect: email_otp_secrets -----
    const [sweepableExpiredOtpRows] = (await harness.conn.execute(
      `SELECT id FROM user_2fa_email_otp_secrets WHERE id = ?`,
      [sweepableExpiredOtpId]
    )) as [Array<{ id: number }>, unknown];
    expect(sweepableExpiredOtpRows.length).toBe(0);
    const [sweepableConsumedOtpRows] = (await harness.conn.execute(
      `SELECT id FROM user_2fa_email_otp_secrets WHERE id = ?`,
      [sweepableConsumedOtpId]
    )) as [Array<{ id: number }>, unknown];
    expect(sweepableConsumedOtpRows.length).toBe(0);
    const [freshUnconsumedOtpRows] = (await harness.conn.execute(
      `SELECT id FROM user_2fa_email_otp_secrets WHERE id = ?`,
      [freshUnconsumedOtpId]
    )) as [Array<{ id: number }>, unknown];
    expect(freshUnconsumedOtpRows.length).toBe(1);
    const [recentConsumedOtpRows] = (await harness.conn.execute(
      `SELECT id FROM user_2fa_email_otp_secrets WHERE id = ?`,
      [recentConsumedOtpId]
    )) as [Array<{ id: number }>, unknown];
    expect(recentConsumedOtpRows.length).toBe(1);

    // ----- Audit_log rows: 4 per-effect .ok + 1 .completed -----
    const [auditRows] = (await harness.conn.execute(
      `SELECT action_type, payload_json FROM audit_log
         WHERE action_type LIKE 'orchestrator.cleanup_tokens.%'
         ORDER BY id ASC`
    )) as [Array<{ action_type: string; payload_json: Record<string, unknown> }>, unknown];
    const actionTypes = auditRows.map((r) => r.action_type);
    expect(actionTypes).toContain(
      'orchestrator.cleanup_tokens.cleanup_expired_account_security_tokens.ok'
    );
    expect(actionTypes).toContain('orchestrator.cleanup_tokens.cleanup_old_used_recovery_codes.ok');
    expect(actionTypes).toContain('orchestrator.cleanup_tokens.cleanup_old_email_otp_codes.ok');
    expect(actionTypes).toContain('orchestrator.cleanup_tokens.completed');

    // Step 2 .ok payload carries the per-bucket breakdown.
    const emailOtpOkRow = auditRows.find(
      (r) => r.action_type === 'orchestrator.cleanup_tokens.cleanup_old_email_otp_codes.ok'
    );
    expect(emailOtpOkRow).toBeDefined();
    expect(emailOtpOkRow!.payload_json).toMatchObject({
      effectName: 'cleanup_old_email_otp_codes',
      deletedExpiredRows: 1,
      deletedConsumedRows: 1,
      deletedRows: 2,
    });

    // .completed payload has totalSteps=3 + Step 2 entry includes the breakdown.
    const completedRow = auditRows.find(
      (r) => r.action_type === 'orchestrator.cleanup_tokens.completed'
    );
    expect(completedRow).toBeDefined();
    expect(completedRow!.payload_json).toMatchObject({
      totalSteps: 3,
      idempotencyKey: `cleanup-tokens:tick:${triggerTimestampMs}`,
    });
    const perStepOutcomes = completedRow!.payload_json.perStepOutcomes as Array<{
      stepIdx: number;
      effectName: string;
      deletedRows: number;
      deletedExpiredRows?: number;
      deletedConsumedRows?: number;
    }>;
    expect(perStepOutcomes.length).toBe(3);
    const emailOtpRollup = perStepOutcomes.find(
      (o) => o.effectName === 'cleanup_old_email_otp_codes'
    );
    expect(emailOtpRollup).toMatchObject({
      stepIdx: 2,
      deletedRows: 2,
      deletedExpiredRows: 1,
      deletedConsumedRows: 1,
    });
  });
});
