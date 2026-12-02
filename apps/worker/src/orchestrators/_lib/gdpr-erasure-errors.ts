/**
 * apps/worker/src/orchestrators/_lib/gdpr-erasure-errors.ts
 *
 * Typed errors for the S91 GDPR full-erasure orchestrator (THIRD admin-
 * triggered orchestrator class clone over the canonical S90 close-cascade
 * pattern; regulated-data cascade variant).
 *
 * S92 — migration 0025 closed the S91 element 5 defensive schema-gap
 * omission (chat_messages.deleted_at + agent_invocations.deleted_at columns
 * added). All 4 effects in the cascade are now ACTIVE; the SCHEMA_GAP_SKIP_
 * REASON marker + SchemaGapInfo interface have been removed. The S91
 * element 5 "defensive omission then migration back-fill" recovery arc
 * remains in the orchestrator pattern's vocabulary as the canonical
 * schema-evolution pattern for future orchestrator-class clones that ship
 * before depended-on schema columns exist.
 */

/**
 * S99 — Extended from 4 to 6 effects (carry-96 closes). The 2 new effects
 * cover the S98 user_2fa_secrets + user_2fa_recovery_codes tables under
 * GDPR Article 17 right-to-erasure. The user_2fa_secrets row is soft-
 * deleted (disabled_at != NULL) preserving the audit-log + the retention-
 * hold semantics; user_2fa_recovery_codes rows are hard-deleted per S99
 * Q4 sign-off (non-PII rows; dangling codeId in audit_log is the canonical
 * pattern for soft-deleted-user references per S91 codification).
 *
 * S102 — Extended from 6 to 7 effects (carry-91 closes). The new effect
 * covers the S102 user_2fa_webauthn_credentials table under GDPR Article
 * 17. Hard-delete per Q9 sign-off (clones the recovery_codes shape; non-
 * PII rows; idempotent retry).
 *
 * S103 — Extended from 7 to 8 effects (carry-92 closes). The new effect
 * covers the S103 user_trusted_devices table under GDPR Article 17. Hard-
 * delete (clones the recovery_codes + webauthn shapes; non-PII rows;
 * idempotent retry). send_gdpr_completion_email bumped from step 6 to
 * step 7.
 *
 * S105 — Extended from 8 to 9 effects. The new effect covers the S105
 * user_2fa_push_subscriptions table under GDPR Article 17. Hard-delete
 * (clones the recovery_codes + webauthn + trusted-device shapes; non-PII
 * rows; idempotent retry). send_gdpr_completion_email bumped from step 7
 * to step 8.
 *
 * S113 — Extended from 9 to 10 effects. The new effect covers the S112
 * user_2fa_email_otp_secrets table under GDPR Article 17. Hard-delete
 * (clones the recovery_codes + webauthn + trusted-device + push shapes;
 * non-PII rows — short-lived OTP codes only; idempotent retry). send_gdpr_
 * completion_email bumped from step 8 to step 9. Codifies "GDPR cascade
 * clears ALL 2FA-class members" at N=5 — FUNCTIONAL CLOSURE (TOTP +
 * recovery codes + WebAuthn + Trusted-device + Push + Email-OTP).
 */
export const GDPR_ERASURE_TOTAL_STEPS = 10;

export type GdprErasureEffectName =
  | 'cascade_soft_delete_chat_messages'
  | 'cascade_soft_delete_agent_invocations'
  | 'accelerate_audit_log_redaction'
  | 'soft_delete_user_2fa_secrets'
  | 'delete_user_2fa_recovery_codes'
  | 'delete_user_2fa_webauthn_credentials'
  | 'delete_user_trusted_devices'
  | 'delete_user_2fa_push_subscriptions'
  | 'delete_user_2fa_email_otp_codes'
  | 'send_gdpr_completion_email';

export class GdprErasureEffectFailedError extends Error {
  constructor(
    public readonly stepIdx: number,
    public readonly effectName: GdprErasureEffectName,
    public readonly underlying: string,
    public readonly attemptNumber: number
  ) {
    super(
      `gdpr-erasure step ${stepIdx} (${effectName}) failed on attempt ${attemptNumber}: ${underlying}`
    );
    this.name = 'GdprErasureEffectFailedError';
  }
}

export class GdprCompletionEmailSendFailedError extends Error {
  constructor(
    public readonly kind: 'misconfigured' | 'send-failed',
    public readonly reason: string,
    public readonly underlying?: unknown
  ) {
    super(`GDPR-completion email failed (${kind}): ${reason}`);
    this.name = 'GdprCompletionEmailSendFailedError';
  }
}
