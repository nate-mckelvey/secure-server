/**
 * apps/web/app/admin/users/_lib/action-types.ts
 *
 * Error classes + result types for the S89 users admin Server Actions
 * (THIRD mutation extension over the canonical S80 first-mutation pattern;
 * FIRST mutation surface over a user-scoped `[US]` table family; FOURTH data
 * point for the S80 first-mutation pattern; SECOND data point for the S88
 * legal/compliance audit-log defense-in-depth layer — now extended to
 * GDPR/CCPA semantics).
 *
 * Lives in a separate non-'use server' file because Next.js refuses to
 * compile a 'use server' file that exports anything other than async
 * functions — and the actions need to throw typed errors that the client
 * components can also reference for typed result narrowing.
 *
 * 2 account-state transitions sharing one canonical result shape:
 *   - softDeleteUserAction       (users.deletedAt: NULL → now())
 *   - unsoftDeleteUserAction     (users.deletedAt: now() → NULL)
 *
 * State machine validation happens server-side via
 * InvalidUserDeleteTransitionError (defense against crafted POSTs). The admin
 * UI hides the inverse button per the current deletedAt state but a crafted
 * POST would still be rejected here.
 *
 * Source + sourceReference are the FRICTION + FORENSIC TRAIL mechanism — admin
 * must select an erasure-request source from the GDPR/CCPA-compliant fixed
 * enum + provide a non-empty trimmed (>=4 chars) free-text reference. GDPR
 * Article 17 / CCPA §1798.105 auditors demand "what was the basis of the
 * erasure"; the audit_log payload is the canonical store (no schema change —
 * per S88 Q3 codification, inherited at S89).
 *
 * Audit log payload defense-in-depth (S80 codification + S88 legal/compliance
 * extension + S89 [US] sub-class — DOUBLES the S88 layer at first reuse with
 * a different regulatory regime; CASL/CAN-SPAM at prospects → GDPR/CCPA at
 * users):
 *   {transitionKind, fromDeletedAt, toDeletedAt, userId, userEmail,
 *    requestSource, requestReference}
 *   INCLUDES userEmail (erasure subject identifier — auditor-required for
 *   GDPR Article 17 / CCPA §1798.105 forensic trail). users.email is NOT NULL
 *   (UNIQUE constraint per Auth.js v5 adapter convention) so NO defensive
 *   '<missing>' placeholder required (distinct from S88 where contactEmail
 *   was nullable on anonymous prospects pre-email-capture).
 *   EXCLUDES name + role + image + emailVerified + createdAt + the entire
 *   @client/auth accounts table linkage (PII / orthogonal account state).
 *   Test asserts both inclusion AND exclusion.
 *
 * NO type-to-confirm guardrail per S87 codification "type-to-confirm applies
 * to high-blast transitions ONLY". Soft-delete is reversible-by-symmetric-
 * action (un-soft-delete restores access within seconds) so the blast is
 * bounded; requestSource + requestReference are the friction mechanism
 * (admin must record the regulatory basis of the erasure).
 *
 * NEW S89 pattern elements unique to the [US] user-scoped mutation sub-class:
 *
 *   (1) SELF-PROTECTION via SelfDeleteForbiddenError — actor cannot soft-
 *       delete their own user account from the admin UI. Server-side rejection
 *       check inserted BEFORE the load query (cheap predicate; no DB round-
 *       trip wasted). UI-level: the soft-delete button is suppressed when
 *       userId === actor.id.
 *
 *   (2) FOUNDER-PROTECTION via FounderDeleteForbiddenError — admins cannot
 *       soft-delete another founder's account from the admin UI (prevents
 *       adversarial founder-removal AND requires multi-founder admin
 *       coordination IF/WHEN that ever happens). Server-side rejection check
 *       inserted AFTER the load query (needs the row to know the role).
 *       With a single founder this is defensive; pioneered for
 *       future multi-founder safety.
 *
 *   (3) NO CASCADE TO TENANT-SIDE DATA per S84 [US] narrow-scope rule —
 *       users.deletedAt is account-state only. chat_sessions / service_orders
 *       / agent_invocations belong to the tenant (via clientId / polymorphic
 *       FK chains), NOT to the user (which can switch tenants without data
 *       following). Cascade-to-tenant-data (e.g. GDPR full erasure including
 *       all tenant-attributed messages where the user authored content) is
 *       deferred to a dedicated GDPR-erasure orchestrator surface in S90+.
 *
 * Path U-password-reset (depends on Resend activation via Path A) is
 * DEFERRED to S90+ post-Path-A.
 */

export type UserSoftDeleteTransitionKind = 'soft_delete' | 'un_soft_delete';

/**
 * S93 — Reauth-request source enum. The 5 canonical categories for admin-
 * initiated force-reauthentication events. NO 'other' option per the S88+S89
 * codification (auditor footgun: admin could stuff anything into 'other'
 * defeating the enum's audit-categorization purpose).
 *
 * Categories deliberately mirror the S89 ERASURE_REQUEST_SOURCES shape so
 * future code-review can recognize the parallel structure without learning
 * a new domain language. They diverge ONLY where session-revocation
 * semantics differ from erasure:
 *
 *   - `security_incident` — credentials suspected to be compromised; admin
 *     forces all outstanding JWTs to be invalidated immediately.
 *   - `suspected_compromise` — softer than incident; admin saw anomalous
 *     activity and wants the user back through OAuth as a precaution.
 *   - `ops_request` — back-channel ops request (user emailed support
 *     asking to "sign me out everywhere," etc.).
 *   - `user_request` — user-driven request via off-channel signal.
 *   - `internal_offboarding` — employee/contractor offboarding lifecycle.
 *
 * NOT included: `policy_rotation` / `bug_response` (fold under
 * `internal_offboarding` or `ops_request` with a descriptive
 * requestReference). NOT included: `password_reset` / `magic_link_reissue`
 * (auth substrate is OAuth-only; passwords and magic-links don't exist
 * here — would be auditor-confusing in this enum).
 */
export const REAUTH_REQUEST_SOURCES = [
  'security_incident',
  'suspected_compromise',
  'ops_request',
  'user_request',
  'internal_offboarding',
] as const;
export type ReauthRequestSource = (typeof REAUTH_REQUEST_SOURCES)[number];

/**
 * S100 — Admin-initiated force-disable 2FA request source enum. SECOND data
 * point in the S89 [US] user-scoped mutation sub-class (S93 force-reauth was
 * FIRST; this DOUBLES). Closes carry-93. The user-facing disable-2FA flow
 * (S98+S99) routes to admin via the disable-form's support link block when
 * recovery codes are exhausted AND the user can't access their authenticator
 * — this is the canonical escape hatch.
 *
 * Categories DELIBERATELY DISJOINT from S88 CONSENT_SOURCES + S89
 * ERASURE_REQUEST_SOURCES + S93 REAUTH_REQUEST_SOURCES + S94
 * REENGAGEMENT_REQUEST_SOURCES + S98 TWO_FACTOR_REQUEST_SOURCES
 * ('self_service'). The cross-enum REJECT guard test asserts disjointness at
 * compile + run time (8TH regulated regime in the codebase; the cumulative
 * codification of cross-enum disjointness is the load-bearing class invariant).
 *
 *   - `support_ticket` — user emailed support@example.com or filed an in-app
 *     ticket; the canonical "lost authenticator AND recovery codes" path.
 *   - `suspected_compromise` — admin saw anomalous activity AND wants to
 *     drop the 2nd factor as part of incident response (the user will
 *     re-enroll under a NEW authenticator post-incident).
 *   - `lost_authenticator_lost_codes` — distinct from support_ticket: admin
 *     observed via Sentry / audit_log that the user has been hitting the
 *     enroll-verify rate limit repeatedly. NO support contact was made.
 *   - `ops_request` — back-channel ops request (e.g. user asked via Slack /
 *     out-of-band channel; admin records the basis).
 *   - `internal_offboarding` — employee / contractor offboarding lifecycle;
 *     admin disables 2FA before / during the soft-delete sequence.
 *
 * NO 'user_request' — that would OVERLAP with S98 'self_service'. The user
 * either self-services via /account/security/2fa/disable OR routes through
 * admin via support_ticket. The two paths are mutually exclusive.
 */
export const ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES = [
  'support_ticket',
  'suspected_compromise',
  'lost_authenticator_lost_codes',
  'ops_request',
  'internal_offboarding',
] as const;
export type AdminForceDisable2faRequestSource =
  (typeof ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES)[number];

/**
 * Erasure-request source enum. The 5 canonical GDPR/CCPA-compliant categories
 * + internal lifecycle states.
 *
 * NO 'other' option per S88 Q4 codification (inherited at S89) — 'other' would
 * defeat the enum's auditor-categorization purpose (admin could stuff anything
 * into 'other').
 *
 * Rarer categories (security_incident / data_breach_response / tos_violation
 * / fraud_remediation) are valid but would dilute the enum; they fold under
 * 'internal_offboarding' or 'ops_cleanup' with a descriptive requestReference.
 */
export const ERASURE_REQUEST_SOURCES = [
  'user_request',
  'gdpr_erasure',
  'ccpa_deletion',
  'internal_offboarding',
  'ops_cleanup',
] as const;
export type ErasureRequestSource = (typeof ERASURE_REQUEST_SOURCES)[number];

export const REQUEST_REFERENCE_MIN_LENGTH = 4;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class UserNotFoundError extends Error {
  constructor(public readonly userId: number) {
    super(`user ${userId} not found`);
    this.name = 'UserNotFoundError';
  }
}

export class InvalidUserIdError extends Error {
  constructor(public readonly rawValue: unknown) {
    super(`userId is required and must be a positive integer (got ${String(rawValue)})`);
    this.name = 'InvalidUserIdError';
  }
}

export class InvalidUserDeleteTransitionError extends Error {
  constructor(
    public readonly attemptedKind: UserSoftDeleteTransitionKind,
    public readonly fromDeletedAt: Date | null
  ) {
    const stateLabel =
      fromDeletedAt === null ? 'active' : `soft-deleted at ${fromDeletedAt.toISOString()}`;
    super(
      `cannot ${attemptedKind} a user whose current state is ${stateLabel} (transition would be a no-op)`
    );
    this.name = 'InvalidUserDeleteTransitionError';
  }
}

export class InvalidErasureRequestSourceError extends Error {
  constructor(public readonly rawValue: unknown) {
    super(
      `requestSource must be one of ${ERASURE_REQUEST_SOURCES.join(', ')} (got ${String(rawValue)})`
    );
    this.name = 'InvalidErasureRequestSourceError';
  }
}

export class MissingRequestReferenceError extends Error {
  constructor() {
    super(
      `requestReference is required and must be at least ${REQUEST_REFERENCE_MIN_LENGTH} non-whitespace characters describing the regulatory basis of the erasure request`
    );
    this.name = 'MissingRequestReferenceError';
  }
}

export class UserUpdateFailedError extends Error {
  constructor(
    public readonly attemptedKind: UserSoftDeleteTransitionKind,
    public readonly underlying?: string
  ) {
    super(
      `user soft-delete update failed for ${attemptedKind}${underlying ? ` (${underlying})` : ''}`
    );
    this.name = 'UserUpdateFailedError';
  }
}

/**
 * SELF-PROTECTION (NEW S89 pattern element specific to the [US] sub-class).
 * Actor cannot mutate their own user account from the admin UI. Server-side
 * defense vs crafted POSTs; UI suppresses the button conditionally too.
 */
export class SelfDeleteForbiddenError extends Error {
  constructor(public readonly actorId: number) {
    super(
      `admin cannot soft-delete their own user account (actorId=${actorId}); use a separate device + a different admin if you really need to lock yourself out`
    );
    this.name = 'SelfDeleteForbiddenError';
  }
}

/**
 * FOUNDER-PROTECTION (NEW S89 pattern element specific to the [US] sub-class).
 * Admins cannot mutate another founder's account from the admin UI. Server-
 * side defense vs crafted POSTs; UI suppresses the button conditionally too.
 * Defensive at N=1 founder today; pioneered for future multi-founder safety.
 */
export class FounderDeleteForbiddenError extends Error {
  constructor(public readonly targetUserId: number) {
    super(
      `admin cannot soft-delete another founder's user account (targetUserId=${targetUserId}); founder-removal requires multi-founder coordination outside the admin UI`
    );
    this.name = 'FounderDeleteForbiddenError';
  }
}

/**
 * S91 — GDPR full-erasure pre-condition violation. The cascade can only run
 * AFTER the S89 soft-delete (`users.deletedAt IS NOT NULL`). If the actor
 * attempts to GDPR-erase an active (deletedAt IS NULL) user, the Server
 * Action rejects via this typed error. UI suppresses the GDPR-erase button
 * when deletedAt is NULL; this is the server-side defense for crafted POSTs.
 */
export class UserNotSoftDeletedError extends Error {
  constructor(public readonly userId: number) {
    super(
      `cannot GDPR-erase user ${userId}: the S89 soft-delete must run first (users.deletedAt IS NULL). Run the soft-delete action first, then re-trigger the GDPR full-erasure.`
    );
    this.name = 'UserNotSoftDeletedError';
  }
}

/**
 * S93 — force-reauthentication pre-condition violation. The force-reauth
 * action rejects when the user is currently soft-deleted (deletedAt IS NOT
 * NULL): a soft-deleted user can't sign in anyway, so forcing them through
 * Google again is a no-op masquerading as a security intervention. The UI
 * suppresses the force-reauth button when deletedAt is set; this is the
 * server-side defense against crafted POSTs.
 */
export class UserSoftDeletedForReauthError extends Error {
  constructor(public readonly userId: number) {
    super(
      `cannot force-reauth user ${userId}: the user is currently soft-deleted (users.deletedAt IS NOT NULL). Soft-deleted users are blocked from signing in regardless; this action would be a no-op.`
    );
    this.name = 'UserSoftDeletedForReauthError';
  }
}

/**
 * S93 — invalid reauth-request source. Defense vs crafted POSTs with arbitrary
 * strings. UI dropdown enumerates the legal values; server-side enum check
 * is the safety net.
 */
export class InvalidReauthRequestSourceError extends Error {
  constructor(public readonly rawValue: unknown) {
    super(
      `requestSource must be one of ${REAUTH_REQUEST_SOURCES.join(', ')} (got ${String(rawValue)})`
    );
    this.name = 'InvalidReauthRequestSourceError';
  }
}

/**
 * S93 — force-reauth UPDATE failed. Wraps the underlying mysql2 driver error
 * with a typed shape the modal can render.
 */
export class ForceReauthUpdateFailedError extends Error {
  constructor(
    public readonly userId: number,
    public readonly underlying?: string
  ) {
    super(`force-reauth update failed for user ${userId}${underlying ? ` (${underlying})` : ''}`);
    this.name = 'ForceReauthUpdateFailedError';
  }
}

/**
 * S100 — Admin force-disable 2FA pre-condition violation: the target user is
 * not currently enrolled in 2FA. Server-side defense against crafted POSTs;
 * the UI suppresses the button when twoFactorEnabledAt IS NULL.
 */
export class UserNotEnrolledIn2faError extends Error {
  constructor(public readonly userId: number) {
    super(
      `cannot force-disable 2FA for user ${userId}: the user is not currently enrolled in 2FA ` +
        `(users.two_factor_enabled_at IS NULL). This action would be a no-op.`
    );
    this.name = 'UserNotEnrolledIn2faError';
  }
}

/**
 * S100 — Admin force-disable 2FA pre-condition violation: the target user is
 * soft-deleted. Soft-deleted users are blocked from sign-in regardless of 2FA
 * state; force-disabling 2FA for them is a no-op. Server-side defense vs
 * crafted POSTs.
 */
export class UserSoftDeletedFor2faDisableError extends Error {
  constructor(public readonly userId: number) {
    super(
      `cannot force-disable 2FA for user ${userId}: the user is currently soft-deleted ` +
        `(users.deleted_at IS NOT NULL). Soft-deleted users are blocked from sign-in regardless; ` +
        `this action would be a no-op.`
    );
    this.name = 'UserSoftDeletedFor2faDisableError';
  }
}

/**
 * S100 — Admin force-disable 2FA: invalid request_source. Defense vs crafted
 * POSTs with arbitrary strings. UI dropdown enumerates the legal values; the
 * server-side enum check is the safety net.
 */
export class InvalidAdminForceDisable2faRequestSourceError extends Error {
  constructor(public readonly rawValue: unknown) {
    super(
      `requestSource must be one of ${ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES.join(', ')} ` +
        `(got ${String(rawValue)})`
    );
    this.name = 'InvalidAdminForceDisable2faRequestSourceError';
  }
}

/**
 * S100 — Admin force-disable 2FA: type-to-confirm mismatch. Admin must type
 * the SUBJECT user's email VERBATIM (per Q-batch sign-off — matches S89
 * soft-delete + S91 GDPR-erase precedent). Server-side check; UI also disables
 * the submit button when the input doesn't match.
 *
 * The error message intentionally avoids echoing the typed value (potential
 * PII / privacy footgun) and the expected value (avoids handing the admin a
 * cribbed answer in the error). Admins recover by re-typing carefully.
 */
export class AdminForceDisable2faTypeConfirmMismatchError extends Error {
  constructor() {
    super(
      `type-to-confirm did not match the subject user's email. ` +
        `Re-type the email exactly as displayed.`
    );
    this.name = 'AdminForceDisable2faTypeConfirmMismatchError';
  }
}

/**
 * S100 — Admin force-disable 2FA: one of the 4 disable steps failed. Wraps
 * the underlying error with the failing step name so the modal can render
 * a useful diagnostic. The 4 steps are:
 *
 *   1. disable_secret              (UPDATE user_2fa_secrets SET disabled_at)
 *   2. delete_unused_recovery_codes (DELETE FROM user_2fa_recovery_codes WHERE used_at IS NULL)
 *   3. flip_two_factor_enabled_at  (UPDATE users SET two_factor_enabled_at = NULL)
 *   4. bump_session_version        (already merged into step 3; same UPDATE)
 *
 * Re-running the action after a partial failure is safe: each step is
 * idempotent (already-disabled secret + already-empty unused codes + already-
 * null enabled_at are all no-ops on retry).
 */
export class AdminForceDisable2faStepFailedError extends Error {
  constructor(
    public readonly userId: number,
    public readonly stepName:
      | 'disable_secret'
      | 'delete_unused_recovery_codes'
      | 'delete_webauthn_credentials'
      | 'delete_trusted_devices'
      | 'delete_push_subscriptions'
      | 'delete_email_otp_codes'
      | 'flip_and_bump',
    public readonly underlying?: string
  ) {
    super(
      `admin force-disable 2FA step '${stepName}' failed for user ${userId}` +
        (underlying ? ` (${underlying})` : '')
    );
    this.name = 'AdminForceDisable2faStepFailedError';
  }
}

// ---------------------------------------------------------------------------
// S299 — TEAM SET-PASSWORD path errors. Founder-gated admin Server Action that
// STAGES a bcrypt password in `user_credentials` so a Google-only team member
// can use the DORMANT credentials login once the founder flips
// CREDENTIALS_LOGIN_ENABLED. Distinct from the destructive [US] mutations:
//   - NO self-protection — setting a password is ADDITIVE; a founder setting
//     their OWN password is a primary use case (zero out-of-band transmission).
//   - FOUNDER-PROTECTION kept — a founder may not set a DIFFERENT founder's
//     password (you'd then know their secret); self is allowed.
//   - The credential write routes through the SAME upsertUserCredentialBcrypt
//     single-writer the reset flow uses (no fork). Validation = the PE-3 reset
//     policy verbatim. NO password / hash ever enters an audit payload (S88).
// ---------------------------------------------------------------------------

/**
 * S299 — set-password policy violation (length / confirm-mismatch). Carries
 * the message produced by the pure `setUserPasswordCore` validation so the
 * modal can render it. NEVER echoes the password itself.
 */
export class InvalidPasswordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPasswordError';
  }
}

/**
 * S299 — founder may not set a DIFFERENT founder's password. Self is allowed
 * (additive provisioning). Server-side defense vs crafted POSTs; the UI
 * suppresses the card for other founders.
 */
export class SetPasswordFounderForbiddenError extends Error {
  constructor(public readonly targetUserId: number) {
    super(
      `admin cannot set another founder's password (targetUserId=${targetUserId}); ` +
        `multi-founder coordination required outside the admin UI`
    );
    this.name = 'SetPasswordFounderForbiddenError';
  }
}

/**
 * S299 — type-to-confirm mismatch. The founder must type the SUBJECT user's
 * email VERBATIM (prevents handing a working password to the wrong account;
 * the S100 force-disable-2FA precedent). The message avoids echoing the typed
 * or expected value.
 */
export class SetPasswordTypeConfirmMismatchError extends Error {
  constructor() {
    super(
      `type-to-confirm did not match the subject user's email. Re-type the email exactly as displayed.`
    );
    this.name = 'SetPasswordTypeConfirmMismatchError';
  }
}

/** S299 — per-IP rate limit tripped on the founder-gated set-password surface. */
export class SetPasswordRateLimitedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(`Too many set-password attempts. Try again in ~${retryAfterSeconds}s.`);
    this.name = 'SetPasswordRateLimitedError';
  }
}

/** S299 — the credential upsert (or hashing) failed. Wraps the never-throws
 *  core's persist_failed outcome with a modal-renderable shape. */
export class SetPasswordPersistFailedError extends Error {
  constructor() {
    super(`Could not save the password. Please try again.`);
    this.name = 'SetPasswordPersistFailedError';
  }
}

// ---------------------------------------------------------------------------
// Result shapes — both transitions share one canonical shape, discriminated
// by `transitionKind`. The modal narrows on `kind === 'soft_delete_transition'`
// and then on `transitionKind` for variant-specific copy.
// ---------------------------------------------------------------------------

export interface SoftDeleteOkResult {
  ok: true;
  kind: 'soft_delete_transition';
  transitionKind: UserSoftDeleteTransitionKind;
  userId: number;
  fromDeletedAt: string | null;
  toDeletedAt: string | null;
  requestSource: ErasureRequestSource;
  message: string;
}

/**
 * S91 result for the gdprEraseUserWithCascadeAction. The synchronous Server
 * Action validates pre-conditions (deletedAt IS NOT NULL + self/founder
 * protection + requestSource enum + requestReference >=4 chars) + writes the
 * action-level audit row + enqueues the BullMQ cascade. The cascade then
 * runs the regulated-data effects (cascade soft-delete OMITTED at S91 per
 * schema-gap defensive omission for chat_messages + agent_invocations
 * deleted_at columns + audit_log payload redaction acceleration + send
 * GDPR-completion email).
 *
 *   - cascadeEnqueued: true  → `cascadeJobId` + `idempotencyKey` populated;
 *                              worker picks up the job and runs the effects
 *   - cascadeEnqueued: false → REDIS_URL was unset OR enqueue threw;
 *                              `cascadeJobId` is null; `idempotencyKey` is
 *                              still populated for admin re-trigger.
 *
 * NOTE: the synchronous half does NOT mutate any rows (the S89 soft-delete
 * already happened upstream). If cascadeEnqueued=false, the post-soft-
 * delete state is unchanged and admin can safely re-trigger.
 */
export interface GdprEraseWithCascadeOkResult {
  ok: true;
  kind: 'gdpr_erase_with_cascade';
  userId: number;
  confirmedSubjectEmail: string;
  requestSource: ErasureRequestSource;
  idempotencyKey: string;
  cascadeEnqueued: boolean;
  cascadeJobId: string | null;
  message: string;
}

/**
 * S93 result for the forceReauthAction. Synchronous Server Action — single
 * UPDATE on users.session_version_bumped_at + audit row + Sentry breadcrumb.
 * No orchestrator / no BullMQ / no Resend. The user discovers the revocation
 * on their next protected-route page load (auth helpers redirect to
 * /auth/signin?reauth=required).
 *
 * Audit log payload defense-in-depth (S88+S89 codification — inherits the
 * legal/compliance layer for the third regulatory regime: account
 * security):
 *   {transitionKind: 'force_reauth', userId, userEmail,
 *    previousBumpedAt, newBumpedAt, requestSource, requestReference,
 *    requestedByUserId}
 *   INCLUDES userEmail (subject identifier — auditor-required for the
 *     security forensic trail).
 *   EXCLUDES name + role + image + emailVerified + googleSsoId + createdAt.
 */
export interface ForceReauthOkResult {
  ok: true;
  kind: 'force_reauth';
  userId: number;
  userEmail: string;
  previousBumpedAt: string | null;
  newBumpedAt: string;
  requestSource: ReauthRequestSource;
  message: string;
}

/**
 * S100 result for the adminForceDisable2faAction. Synchronous Server Action —
 * 4-step idempotent disable sequence:
 *   1. disable_secret              (clones S99 disableActiveUser2faSecretByUserId)
 *   2. delete_unused_recovery_codes (clones S99 deleteUnusedRecoveryCodesByUserId)
 *   3. flip users.two_factor_enabled_at = NULL
 *   4. bump users.session_version_bumped_at = NOW() (so OTHER sessions force-reauth)
 * No orchestrator / no BullMQ / no Resend.
 *
 * Audit log payload defense-in-depth (S88+S89+S91+S93 codification — extends
 * the legal/compliance layer to a 5th regulated regime: account-security 2FA-
 * disable):
 *   {transitionKind: 'admin_force_disable_2fa', userId, userEmail,
 *    previousTwoFactorEnabledAt, deletedRecoveryCodes, requestSource,
 *    requestReference, requestedByUserId}
 *   INCLUDES userEmail (subject identifier — auditor-required for the
 *     security forensic trail; matches S93 force-reauth shape).
 *   EXCLUDES the SUBJECT'S name / role / image / emailVerified / googleSsoId /
 *     createdAt / any 2FA secret material (encrypted blob bytes never leave
 *     the DB layer).
 *
 * SAME-SESSION-PRESERVATION (S99 codification) does NOT apply: admin operates
 * on a DIFFERENT user's session. The admin's own session stays valid (admin
 * action runs in the admin's session, but the bump targets the subject's
 * users row, not the admin's).
 */
export interface AdminForceDisable2faOkResult {
  ok: true;
  kind: 'admin_force_disable_2fa';
  userId: number;
  userEmail: string;
  previousTwoFactorEnabledAt: string;
  /** Count of unused recovery_codes rows DELETEd in step 2 (informational). */
  deletedRecoveryCodes: number;
  requestSource: AdminForceDisable2faRequestSource;
  message: string;
}

/**
 * S299 result for the adminSetUserPasswordAction. Synchronous Server Action —
 * stages a bcrypt password via the shared upsertUserCredentialBcrypt writer +
 * best-effort invalidates outstanding reset tokens. No orchestrator / BullMQ /
 * Resend. NO session bump (additive provisioning is orthogonal to the existing
 * force-reauth action).
 *
 * Audit log payload defense-in-depth (S88 class): INCLUDES userEmail (subject
 * identifier) + credentialCreated + outstandingResetTokensExpired + actorUserId.
 * EXCLUDES the password plaintext + the stored bcrypt hash + name / role /
 * image / emailVerified (NEVER any credential material).
 *
 *   - credentialCreated: true  → a NEW user_credentials row was inserted
 *     (first password for a Google-only team member).
 *   - credentialCreated: false → an existing row was ROTATED (idempotent re-set).
 */
export interface AdminSetPasswordOkResult {
  ok: true;
  kind: 'admin_set_password';
  userId: number;
  userEmail: string;
  credentialCreated: boolean;
  outstandingResetTokensExpired: number | null;
  /** Whether credentials login is currently enabled (false ⇒ the row is staged
   *  and inert until the founder-gated flag flip). Informational for the modal. */
  credentialsLoginEnabled: boolean;
  message: string;
}

export type SerializedActionResult =
  | SoftDeleteOkResult
  | GdprEraseWithCascadeOkResult
  | ForceReauthOkResult
  | AdminForceDisable2faOkResult
  | AdminSetPasswordOkResult
  | { ok: false; name: string; message: string };
