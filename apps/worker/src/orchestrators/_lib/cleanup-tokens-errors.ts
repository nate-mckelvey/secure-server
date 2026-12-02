/**
 * apps/worker/src/orchestrators/_lib/cleanup-tokens-errors.ts
 *
 * Typed errors for the S100 cleanup-tokens orchestrator. N=2 consumer of the
 * scheduler-cron-triggered orchestrator class (N=1 = S69 brand-os-stale-sweep,
 * dispatcher-only). FIRST scheduler-cron-triggered cascade-with-audit.
 *
 * Layered with the same convention as the apps/web admin Server Actions
 * (S87/S88/S89) and the S90 close-cascade orchestrator: one typed error per
 * discrete failure mode + a `name` property the worker's `'failed'` event
 * listener narrows on for dead-letter routing.
 */

/**
 * Step index within the cascade — 0-based, fixed to 4 effects
 * (account-security tokens, used recovery codes, email-OTP codes,
 * chat-claim tokens).
 */
export const CLEANUP_TOKENS_TOTAL_STEPS = 3;

export type CleanupTokensEffectName =
  | 'cleanup_expired_account_security_tokens'
  | 'cleanup_old_used_recovery_codes'
  | 'cleanup_old_email_otp_codes';

/**
 * Per-effect failure thrown when a single step of the cleanup cascade fails.
 * Carries structured context so the dead-letter handler can render an admin-
 * facing notification email naming WHICH effect failed at WHICH attempt with
 * the underlying cause.
 *
 * BullMQ retries the WHOLE job (not per-step) — re-running a prior-successful
 * effect is safe because every effect is idempotent (DELETE with terminal-
 * state WHERE filter):
 *
 *   - cleanup_expired_account_security_tokens
 *       WHERE redeemed_at IS NOT NULL AND expires_at < cutoff → on retry,
 *       the rows DELETEd on the first successful attempt are GONE so a
 *       second pass selects 0 rows. Idempotent.
 *
 *   - cleanup_old_used_recovery_codes
 *       WHERE used_at IS NOT NULL AND used_at < cutoff → idempotent.
 *
 *   - cleanup_old_email_otp_codes (S113)
 *       Two-bucket sweep: expired-unconsumed rows past 1d (codes already past
 *       their 10-min TTL with no consume event) + consumed rows past 90d
 *       (forensic). Both WHERE filters are terminal-state DELETEs so retries
 *       are idempotent.
 *
 *       WHERE expires_at < cutoff AND claimed_at IS NULL → idempotent.
 *       Claimed rows survive forever (forensic trail).
 */
export class CleanupTokensEffectFailedError extends Error {
  constructor(
    public readonly stepIdx: number,
    public readonly effectName: CleanupTokensEffectName,
    public readonly underlying: string,
    public readonly attemptNumber: number
  ) {
    super(
      `cleanup-tokens step ${stepIdx} (${effectName}) failed on attempt ${attemptNumber}: ${underlying}`
    );
    this.name = 'CleanupTokensEffectFailedError';
  }
}
