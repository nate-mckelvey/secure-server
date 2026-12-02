/**
 * apps/web/app/admin/users/actions.ts — S89 admin mutations.
 *
 * THIRD MUTATION EXTENSION over the canonical S80 first-mutation pattern;
 * FIRST mutation surface over a user-scoped `[US]` table family; FOURTH data
 * point for the S80 first-mutation pattern; SECOND data point for the S88
 * legal/compliance audit-log defense-in-depth layer — now extended to
 * GDPR/CCPA semantics.
 *
 * Two Server Actions cover the reversible-pair account-state toggle:
 *
 *   - softDeleteUserAction       (users.deletedAt: NULL  → now())
 *   - unsoftDeleteUserAction     (users.deletedAt: now() → NULL)
 *
 * Each action: requireFounder → coerce userId → SELF-PROTECTION check
 *              (actor.id !== userId; cheap predicate; no DB round-trip before
 *              reject) → coerce requestSource + requestReference (cheap;
 *              before DB) → load row (404 if missing) → FOUNDER-PROTECTION
 *              check (row.role !== 'founder' OR row.id === actor.id; needs
 *              the row) → validate current deletedAt state against allowed-
 *              from discriminator → UPDATE users.deletedAt via
 *              adminScopedQuery → auditLog (defense-in-depth payload INCLUDES
 *              userEmail; EXCLUDES name / role / image / emailVerified /
 *              createdAt) → logger.info → Sentry warning breadcrumb (account-
 *              state mutation; names the deferred cascade-to-tenant-data
 *              dependency in plain text) → revalidatePath list + detail
 *              → typed result.
 *   catch: Sentry.captureException + tags → toActionError(err).
 *
 * Per S89 Q1 sign-off: SCOPE = soft-delete + un-soft-delete ONLY. Password-
 * reset deferred to S90+ post-Path-A (depends on Resend activation). Role-flip
 * deferred indefinitely (no current need at N=1 founder).
 *
 * Per S89 Q2 sign-off: NO schema-adjacent helper. The UPDATE wraps directly
 * in adminScopedQuery — matches the S80 nateReviewedAt + S87 status-transition
 * + S88 consent-toggle precedent (simple single-row workflow disposition;
 * exactly one writer; no convergence concerns). Future migration to a helper
 * IF a 2nd write-side consumer emerges (e.g. user-side self-service account
 * deletion from a future dashboard preferences page; GDPR-erasure orchestrator
 * batch-soft-deleting a class of users).
 *
 * Per S89 Q3 sign-off: requestSource enum = {user_request, gdpr_erasure,
 * ccpa_deletion, internal_offboarding, ops_cleanup}. NO 'other' option
 * (auditor footgun per S88 codification). requestSource + requestReference
 * persist in audit_log payload ONLY — no schema change.
 *
 * Per S89 Q4 sign-off: SOFT-PROTECTION ONLY (server-side rejection +
 * conditional UI button suppression). Multi-founder approval workflow is
 * overkill at N=1 founder. SelfDeleteForbiddenError + FounderDeleteForbidden-
 * Error together are sufficient defense.
 *
 * CRITICAL legal/compliance constraint: the admin UI is for RECORDING off-
 * channel erasure requests OR internal offboarding events. Admin can initiate
 * soft-deletes for internal offboarding (employee leaving, service provider
 * rotation, etc.) but for user-driven GDPR/CCPA erasure requests, the admin
 * records the off-channel request via the requestSource enum + requestReference
 * free-text. The confirm modal REQUIRES the admin to explicitly select a
 * requestSource + provide a non-empty trimmed (>=4 chars) requestReference;
 * both flow into the audit_log payload as the forensic trail.
 *
 * Soft-delete does NOT cascade to tenant-side data per S84 [US] narrow-scope
 * rule. Cascade-to-tenant-data (e.g. GDPR full erasure including all tenant-
 * attributed messages where the user authored content) deferred to a dedicated
 * GDPR-erasure orchestrator surface in S90+ (similar shape to the S89+ close-
 * cascade orchestrator from carry-51). The Sentry warning breadcrumb names
 * the deferred cascade in plain text so admins reviewing breadcrumbs see what
 * was NOT done in the action.
 */

'use server';

import { revalidatePath } from 'next/cache';
import { headers } from 'next/headers';
import * as Sentry from '@sentry/nextjs';

import { requireFounder } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import { checkPerIpRateLimit } from '@/lib/rate-limit/per-ip';
import { isCredentialsLoginEnabled } from '@/lib/credentials-auth/credentials-login-flag';
import { setUserPasswordCore } from '@/lib/credentials-auth/set-password-core';
import {
  logger,
  adminScopedQuery,
  buildGdprEraseUserIdempotencyKey,
  enqueueGdprEraseUser,
  hashPasswordBcrypt,
  CREDENTIALS_PASSWORD_RESET_TOKEN_KIND,
} from '@client/shared';
import {
  db,
  users,
  eq,
  deleteAllEmailOtpCodesByUserId,
  deleteAllPushSubscriptionsByUserId,
  deleteAllTrustedDevicesByUserId,
  deleteAllWebauthnCredentialsByUserId,
  disableActiveUser2faSecretByUserId,
  deleteUnusedRecoveryCodesByUserId,
  upsertUserCredentialBcrypt,
  expireOutstandingAccountSecurityTokensForUser,
  type User,
} from '@client/db';

import {
  UserNotFoundError,
  InvalidUserIdError,
  InvalidUserDeleteTransitionError,
  InvalidErasureRequestSourceError,
  InvalidReauthRequestSourceError,
  InvalidAdminForceDisable2faRequestSourceError,
  MissingRequestReferenceError,
  UserUpdateFailedError,
  SelfDeleteForbiddenError,
  FounderDeleteForbiddenError,
  UserNotSoftDeletedError,
  UserSoftDeletedForReauthError,
  UserSoftDeletedFor2faDisableError,
  UserNotEnrolledIn2faError,
  AdminForceDisable2faTypeConfirmMismatchError,
  AdminForceDisable2faStepFailedError,
  ForceReauthUpdateFailedError,
  InvalidPasswordError,
  SetPasswordFounderForbiddenError,
  SetPasswordTypeConfirmMismatchError,
  SetPasswordRateLimitedError,
  SetPasswordPersistFailedError,
  ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES,
  ERASURE_REQUEST_SOURCES,
  REAUTH_REQUEST_SOURCES,
  REQUEST_REFERENCE_MIN_LENGTH,
  type SerializedActionResult,
  type UserSoftDeleteTransitionKind,
  type ErasureRequestSource,
  type ReauthRequestSource,
  type AdminForceDisable2faRequestSource,
} from './_lib/action-types';
import { makeActionErrorMapper, RAW_INTERNAL_ERROR } from '@/lib/action-errors';
import { typedConfirmMatches } from '@/lib/typed-confirm';

/**
 * S91 total step count for GDPR full-erasure cascade. All 4 effects are
 * ACTIVE post-S92 migration 0025 (which added the chat_messages.deleted_at
 * + agent_invocations.deleted_at columns and closed the S91 element 5
 * defensive schema-gap omission). The effects are:
 *
 *   (0) cascade soft-delete chat_messages (role='user' filter)
 *   (1) cascade soft-delete agent_invocations
 *   (2) accelerate audit_log redaction
 *   (3) send GDPR-completion email
 */
const GDPR_ERASURE_TOTAL_STEPS = 4;

const REVALIDATE_LIST = '/admin/users';

// ---------------------------------------------------------------------------
// State machine — discriminator on `deletedAt IS NULL` vs `IS NOT NULL`. A
// no-op transition (soft-deleting an already-deleted user, un-soft-deleting
// an active user) is rejected to keep the audit-log trail meaningful (every
// row reflects a real state change).
// ---------------------------------------------------------------------------

const ALLOWED_FROM_IS_DELETED: Record<UserSoftDeleteTransitionKind, boolean> = {
  soft_delete: false, // user must currently be active (deletedAt IS NULL)
  un_soft_delete: true, // user must currently be soft-deleted (deletedAt IS NOT NULL)
};

// ---------------------------------------------------------------------------
// Input coercion + validation
// ---------------------------------------------------------------------------

function coerceUserId(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    throw new InvalidUserIdError(raw);
  }
  return n;
}

function coerceErasureRequestSource(raw: unknown): ErasureRequestSource {
  if (typeof raw !== 'string') {
    throw new InvalidErasureRequestSourceError(raw);
  }
  if (!(ERASURE_REQUEST_SOURCES as readonly string[]).includes(raw)) {
    throw new InvalidErasureRequestSourceError(raw);
  }
  return raw as ErasureRequestSource;
}

function coerceRequestReference(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new MissingRequestReferenceError();
  }
  const trimmed = raw.trim();
  if (trimmed.length < REQUEST_REFERENCE_MIN_LENGTH) {
    throw new MissingRequestReferenceError();
  }
  return trimmed;
}

function coerceReauthRequestSource(raw: unknown): ReauthRequestSource {
  if (typeof raw !== 'string') {
    throw new InvalidReauthRequestSourceError(raw);
  }
  if (!(REAUTH_REQUEST_SOURCES as readonly string[]).includes(raw)) {
    throw new InvalidReauthRequestSourceError(raw);
  }
  return raw as ReauthRequestSource;
}

function coerceAdminForceDisable2faRequestSource(raw: unknown): AdminForceDisable2faRequestSource {
  if (typeof raw !== 'string') {
    throw new InvalidAdminForceDisable2faRequestSourceError(raw);
  }
  if (!(ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES as readonly string[]).includes(raw)) {
    throw new InvalidAdminForceDisable2faRequestSourceError(raw);
  }
  return raw as AdminForceDisable2faRequestSource;
}

/**
 * Load the target row of an admin user action, with FOUNDER-PROTECTION: a
 * founder may act on their own row but never on another founder's
 * (`forbidden` names the error each action reports). Missing row →
 * UserNotFoundError.
 */
async function loadTargetUserGuarded(
  userId: number,
  actor: { id: number },
  reason: string,
  forbidden: new (userId: number) => Error = FounderDeleteForbiddenError
): Promise<User> {
  const rows = await adminScopedQuery(reason, async () =>
    db.select().from(users).where(eq(users.id, userId)).limit(1)
  );
  const row = rows[0];
  if (!row) throw new UserNotFoundError(userId);
  if (row.role === 'founder' && row.id !== actor.id) throw new forbidden(userId);
  return row;
}

const toActionError = makeActionErrorMapper(
  [
    UserNotFoundError,
    InvalidUserIdError,
    InvalidUserDeleteTransitionError,
    InvalidErasureRequestSourceError,
    InvalidReauthRequestSourceError,
    InvalidAdminForceDisable2faRequestSourceError,
    MissingRequestReferenceError,
    UserUpdateFailedError,
    SelfDeleteForbiddenError,
    FounderDeleteForbiddenError,
    UserNotSoftDeletedError,
    UserSoftDeletedForReauthError,
    UserSoftDeletedFor2faDisableError,
    UserNotEnrolledIn2faError,
    AdminForceDisable2faTypeConfirmMismatchError,
    AdminForceDisable2faStepFailedError,
    ForceReauthUpdateFailedError,
    InvalidPasswordError,
    SetPasswordFounderForbiddenError,
    SetPasswordTypeConfirmMismatchError,
    SetPasswordRateLimitedError,
    SetPasswordPersistFailedError,
  ],
  RAW_INTERNAL_ERROR
);

// ---------------------------------------------------------------------------
// Shared transition executor — both actions funnel through this so the
// pattern (self-protect → validate inputs → load → founder-protect → validate
// state → UPDATE → audit → log → Sentry → revalidate) is single-sourced.
// ---------------------------------------------------------------------------

async function runSoftDeleteTransition(
  kind: UserSoftDeleteTransitionKind,
  formData: FormData
): Promise<SerializedActionResult> {
  try {
    const founder = await requireFounder('/admin/users');
    const userId = coerceUserId(formData.get('userId'));

    // SELF-PROTECTION (NEW S89 pattern element). Cheap predicate inserted
    // BEFORE the load query so we don't waste a DB round-trip when the
    // actor crafted a POST against their own id. UI-level: the button is
    // suppressed when userId === actor.id.
    if (userId === founder.id) {
      throw new SelfDeleteForbiddenError(founder.id);
    }

    const requestSource = coerceErasureRequestSource(formData.get('requestSource'));
    const requestReference = coerceRequestReference(formData.get('requestReference'));

    // Load the row so we have the current deletedAt state + email + role for
    // FOUNDER-PROTECTION + state machine validation + the forensic trail.
    // Returns 404 if missing.
    const row = await loadTargetUserGuarded(userId, founder, `admin.user.${kind}.load_row`);

    // Server-side state machine validation. Defense against crafted POSTs:
    // even if the page hides the inverse button conditionally, the action
    // rejects a no-op transition (e.g. soft-deleting an already-deleted user).
    const fromDeletedAt = row.deletedAt;
    const fromIsDeleted = fromDeletedAt !== null;
    if (fromIsDeleted !== ALLOWED_FROM_IS_DELETED[kind]) {
      throw new InvalidUserDeleteTransitionError(kind, fromDeletedAt);
    }

    const now = new Date();
    const toDeletedAt = kind === 'soft_delete' ? now : null;

    try {
      await adminScopedQuery(`admin.user.${kind}.persist`, async () =>
        db.update(users).set({ deletedAt: toDeletedAt, updatedAt: now }).where(eq(users.id, userId))
      );
    } catch (helperErr) {
      const cause = helperErr instanceof Error ? helperErr.message : undefined;
      throw new UserUpdateFailedError(kind, cause);
    }

    // Defense-in-depth audit payload — S88 LEGAL/COMPLIANCE layer extended
    // to GDPR/CCPA semantics. INCLUDES userEmail (erasure subject identifier
    // — auditor-required for GDPR Article 17 / CCPA §1798.105 forensic
    // trail). users.email is NOT NULL (UNIQUE constraint per Auth.js v5
    // adapter convention) so NO defensive '<missing>' placeholder needed
    // (distinct from S88 where contactEmail was nullable). EXCLUDES name +
    // role + image + emailVerified + createdAt (orthogonal account state).
    // Test asserts BOTH the inclusion AND the exclusions.
    const userEmail = row.email;
    const fromDeletedAtIso = fromDeletedAt !== null ? fromDeletedAt.toISOString() : null;
    const toDeletedAtIso = toDeletedAt !== null ? toDeletedAt.toISOString() : null;

    await auditLog({
      actionType: `admin.user.${pastTenseFor(kind)}`,
      actorUserId: founder.id,
      targetType: 'user',
      targetId: userId,
      payload: {
        transitionKind: kind,
        fromDeletedAt: fromDeletedAtIso,
        toDeletedAt: toDeletedAtIso,
        userId,
        userEmail,
        requestSource,
        requestReference,
      },
      auditReason: `Admin (${founder.email}) ${kind} user ${userId} (${fromIsDeleted ? 'soft-deleted' : 'active'} → ${toDeletedAt === null ? 'active' : 'soft-deleted'}; source=${requestSource})`,
    });

    logger.info(`admin.user.${pastTenseFor(kind)}.ok`, {
      userId,
      actorUserId: founder.id,
      fromDeletedAt: fromDeletedAtIso,
      toDeletedAt: toDeletedAtIso,
      requestSource,
    });

    // Account-state mutation (single-user blast radius — distinct from S87
    // tenant-wide blast) → Sentry breadcrumb at WARNING level per S87
    // codification "tenant-state mutations / user-affecting mutations".
    // Message names the deferred cascade-to-tenant-data dependency in plain
    // text so admins reviewing breadcrumbs see what was NOT done in the
    // action.
    Sentry.addBreadcrumb({
      category: 'admin.user',
      level: 'warning',
      message: cascadingImpactMessage(kind, userId, founder.email),
      data: {
        userId,
        transitionKind: kind,
        fromDeletedAt: fromDeletedAtIso,
        toDeletedAt: toDeletedAtIso,
        requestSource,
        actorUserId: founder.id,
      },
    });

    revalidatePath(REVALIDATE_LIST);
    revalidatePath(`/admin/users/${userId}`);

    return {
      ok: true,
      kind: 'soft_delete_transition',
      transitionKind: kind,
      userId,
      fromDeletedAt: fromDeletedAtIso,
      toDeletedAt: toDeletedAtIso,
      requestSource,
      message: successMessage(kind, userId, requestSource),
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: `admin.user.${kind}` } });
    return toActionError(err);
  }
}

function pastTenseFor(kind: UserSoftDeleteTransitionKind): string {
  switch (kind) {
    case 'soft_delete':
      return 'soft_deleted';
    case 'un_soft_delete':
      return 'un_soft_deleted';
  }
}

function cascadingImpactMessage(
  kind: UserSoftDeleteTransitionKind,
  userId: number,
  actorEmail: string
): string {
  switch (kind) {
    case 'soft_delete':
      return `admin.user.soft_deleted userId=${userId} actor=${actorEmail} — account sign-in now BLOCKED (auth-helpers redirects to /auth/signin). This action does NOT cascade to tenant-side data (chat_sessions / service_orders / agent_invocations attributed to this user remain on the tenant per S84 [US] narrow-scope rule). Full GDPR erasure including tenant-attributed messages deferred to S90+ GDPR-erasure orchestrator.`;
    case 'un_soft_delete':
      return `admin.user.un_soft_deleted userId=${userId} actor=${actorEmail} — account sign-in now RESTORED. This action does NOT replay any prior cascaded effects (sessions remain as they were; no re-attribution).`;
  }
}

function successMessage(
  kind: UserSoftDeleteTransitionKind,
  userId: number,
  requestSource: ErasureRequestSource
): string {
  const subject = `User #${userId}`;
  switch (kind) {
    case 'soft_delete':
      return `${subject} SOFT-DELETED (recorded basis: ${requestSource}). Sign-in is now blocked. Tenant-side data is preserved per [US] narrow-scope rule; full GDPR erasure requires a separate orchestrator.`;
    case 'un_soft_delete':
      return `${subject} UN-SOFT-DELETED (recorded basis: ${requestSource}). Sign-in is now restored.`;
  }
}

// ---------------------------------------------------------------------------
// Public actions — thin wrappers around runSoftDeleteTransition
// ---------------------------------------------------------------------------

export async function softDeleteUserAction(
  _prev: SerializedActionResult | null,
  formData: FormData
): Promise<SerializedActionResult> {
  return runSoftDeleteTransition('soft_delete', formData);
}

export async function unsoftDeleteUserAction(
  _prev: SerializedActionResult | null,
  formData: FormData
): Promise<SerializedActionResult> {
  return runSoftDeleteTransition('un_soft_delete', formData);
}

// ===========================================================================
// S91 — THIRD admin-triggered orchestrator class clone over the canonical
// S90 close-cascade pattern. Regulated-data cascade variant for GDPR Article
// 17 / CCPA §1798.105 erasure requests.
//
// Pre-conditions enforced here (BEFORE enqueue):
//   - founder gate (requireFounder)
//   - userId is a positive integer
//   - SELF-PROTECTION: actor.id !== userId (inherits S89)
//   - requestSource ∈ ERASURE_REQUEST_SOURCES (inherits S89)
//   - requestReference is non-empty trimmed >=4 chars (inherits S89)
//   - user row exists
//   - FOUNDER-PROTECTION: row.role !== 'founder' OR row.id === actor.id
//     (inherits S89)
//   - PRE-CONDITION FOR GDPR-ERASURE: user.deletedAt IS NOT NULL (NEW S91
//     element 2 — the S89 soft-delete must have already run)
//
// Worker-dormant fallback: when REDIS_URL is unset OR enqueue throws, the
// Server Action returns cascadeEnqueued=false + the synchronous audit row
// is STILL written. The synchronous half does NOT mutate the user row
// (S89 soft-delete already happened); if cascadeEnqueued=false, the
// post-soft-delete state is unchanged.
//
// S92 — migration 0025 added chat_messages.deleted_at + agent_invocations.
// deleted_at columns and closed the S91 element 5 defensive schema-gap
// omission. All 4 cascade effects are now ACTIVE.
// ===========================================================================

async function runGdprEraseUserWithCascade(formData: FormData): Promise<SerializedActionResult> {
  const sentryArea = 'admin.user.gdpr_erase_with_cascade';
  try {
    const founder = await requireFounder('/admin/users');
    const userId = coerceUserId(formData.get('userId'));

    // SELF-PROTECTION (inherits S89). Cheap predicate BEFORE the load query.
    if (userId === founder.id) {
      throw new SelfDeleteForbiddenError(founder.id);
    }

    // S89 inputs — validated BEFORE the load query (no wasted DB round-trip).
    const requestSource = coerceErasureRequestSource(formData.get('requestSource'));
    const requestReference = coerceRequestReference(formData.get('requestReference'));

    // Load the row for FOUNDER-PROTECTION + pre-condition check +
    // confirmedSubjectEmail hydration (the email is captured BEFORE the
    // cascade redacts it; passed via the BullMQ job payload).
    const row = await loadTargetUserGuarded(
      userId,
      founder,
      'admin.user.gdpr_erase_with_cascade.load_row'
    );

    // PRE-CONDITION (NEW S91 element 2). users.deletedAt MUST be set (S89
    // soft-delete already ran). Server-side defense against crafted POSTs
    // even though the UI suppresses the GDPR-erase button when deletedAt
    // IS NULL.
    if (row.deletedAt === null) {
      throw new UserNotSoftDeletedError(userId);
    }

    const confirmedSubjectEmail = row.email;
    const now = new Date();
    const triggerTimestampMs = now.getTime();
    const idempotencyKey = buildGdprEraseUserIdempotencyKey({
      userId,
      triggerTimestampMs,
    });

    // Synchronous action-level audit row carrying the idempotencyKey +
    // confirmedSubjectEmail + the legal/compliance forensic trail
    // (requestSource + requestReference). INCLUDES confirmedSubjectEmail
    // (auditor-required per S89 codification). EXCLUDES name + role + image +
    // emailVerified + createdAt (orthogonal account state per S89).
    await auditLog({
      actionType: 'admin.user.gdpr_erase_with_cascade.started',
      actorUserId: founder.id,
      targetType: 'user',
      targetId: userId,
      payload: {
        userId,
        confirmedSubjectEmail,
        requestSource,
        requestReference,
        idempotencyKey,
        triggerTimestampMs,
      },
      auditReason: `Admin (${founder.email}) gdpr_erase_with_cascade user ${userId} (source=${requestSource}; idempotencyKey=${idempotencyKey})`,
    });

    logger.info('admin.user.gdpr_erase_with_cascade.started', {
      userId,
      actorUserId: founder.id,
      requestSource,
      idempotencyKey,
    });

    // Sentry breadcrumb at WARNING level per S87+S89+S90 codification. Names
    // the cascade effects in plain text so admins reviewing breadcrumbs see
    // the full cascade scope.
    Sentry.addBreadcrumb({
      category: 'admin.user',
      level: 'warning',
      message: `admin.user.gdpr_erase_with_cascade.started userId=${userId} actor=${founder.email} requestSource=${requestSource} idempotencyKey=${idempotencyKey} — cascade will: cascade soft-delete chat_messages (role='user') + cascade soft-delete agent_invocations + accelerate audit_log redaction + send GDPR-completion email via Resend`,
      data: {
        userId,
        actorUserId: founder.id,
        requestSource,
        idempotencyKey,
      },
    });

    revalidatePath(REVALIDATE_LIST);
    revalidatePath(`/admin/users/${userId}`);

    const cascadeOutcome = await tryEnqueueGdprEraseUser({
      userId,
      triggerTimestampMs,
      actorUserId: founder.id,
      confirmedSubjectEmail,
      requestSource,
      requestReference,
      idempotencyKey,
      founderEmail: founder.email,
    });

    return {
      ok: true,
      kind: 'gdpr_erase_with_cascade',
      userId,
      confirmedSubjectEmail,
      requestSource,
      idempotencyKey,
      cascadeEnqueued: cascadeOutcome.enqueued,
      cascadeJobId: cascadeOutcome.enqueued ? cascadeOutcome.jobId : null,
      message: cascadeOutcome.enqueued
        ? `GDPR full-erasure enqueued for user #${userId} (idempotencyKey=${idempotencyKey}). Cascade running in background — soft-delete user-authored chat_messages + soft-delete agent_invocations + accelerate audit_log redaction + send completion email. Refresh in ~30s to see progress.`
        : `GDPR full-erasure NOT enqueued (${cascadeOutcome.reason}). Re-trigger once the worker is healthy.`,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: sentryArea } });
    return toActionError(err);
  }
}

/**
 * Attempt to enqueue the BullMQ GDPR full-erasure orchestrator job. Never throws.
 */
async function tryEnqueueGdprEraseUser(opts: {
  userId: number;
  triggerTimestampMs: number;
  actorUserId: number;
  confirmedSubjectEmail: string;
  requestSource: ErasureRequestSource;
  requestReference: string;
  idempotencyKey: string;
  founderEmail: string;
}): Promise<{ enqueued: true; jobId: string } | { enqueued: false; reason: string }> {
  if (!process.env.REDIS_URL) {
    Sentry.addBreadcrumb({
      category: 'orchestrator.gdpr_erasure',
      level: 'warning',
      message: `orchestrator.gdpr_erasure.enqueue_skipped_worker_dormant userId=${opts.userId} actor=${opts.founderEmail} idempotencyKey=${opts.idempotencyKey} — REDIS_URL unset; GDPR-erasure NOT performed`,
      data: {
        userId: opts.userId,
        actorUserId: opts.actorUserId,
        idempotencyKey: opts.idempotencyKey,
      },
    });
    logger.warn('admin.user.gdpr_erase_with_cascade.enqueue_skipped_worker_dormant', {
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      idempotencyKey: opts.idempotencyKey,
    });
    return { enqueued: false, reason: 'worker dormant — REDIS_URL unset' };
  }

  try {
    const jobId = await enqueueGdprEraseUser({
      userId: opts.userId,
      triggerTimestampMs: opts.triggerTimestampMs,
      actorUserId: opts.actorUserId,
      confirmedSubjectEmail: opts.confirmedSubjectEmail,
      requestSource: opts.requestSource,
      requestReference: opts.requestReference,
    });

    await auditLog({
      actionType: 'orchestrator.gdpr_erasure.enqueued',
      actorUserId: opts.actorUserId,
      targetType: 'user',
      targetId: opts.userId,
      payload: {
        idempotencyKey: opts.idempotencyKey,
        userId: opts.userId,
        actorUserId: opts.actorUserId,
        totalSteps: GDPR_ERASURE_TOTAL_STEPS,
        confirmedSubjectEmail: opts.confirmedSubjectEmail,
        requestSource: opts.requestSource,
        jobId,
      },
      auditReason: `GDPR-erasure cascade enqueued for user ${opts.userId} by ${opts.founderEmail} (source=${opts.requestSource}; idempotencyKey=${opts.idempotencyKey})`,
    });

    Sentry.addBreadcrumb({
      category: 'orchestrator.gdpr_erasure',
      level: 'warning',
      message: `orchestrator.gdpr_erasure.enqueued userId=${opts.userId} actor=${opts.founderEmail} jobId=${jobId} totalSteps=${GDPR_ERASURE_TOTAL_STEPS}`,
      data: {
        userId: opts.userId,
        actorUserId: opts.actorUserId,
        idempotencyKey: opts.idempotencyKey,
        jobId,
      },
    });

    logger.info('admin.user.gdpr_erase_with_cascade.enqueued', {
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      idempotencyKey: opts.idempotencyKey,
      jobId,
    });

    return { enqueued: true, jobId };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    Sentry.captureException(err, {
      tags: { area: 'admin.user.gdpr_erase_with_cascade.enqueue' },
      extra: {
        userId: opts.userId,
        actorUserId: opts.actorUserId,
        idempotencyKey: opts.idempotencyKey,
      },
    });
    Sentry.addBreadcrumb({
      category: 'orchestrator.gdpr_erasure',
      level: 'warning',
      message: `orchestrator.gdpr_erasure.enqueue_failed userId=${opts.userId} actor=${opts.founderEmail} idempotencyKey=${opts.idempotencyKey} — ${message}`,
      data: {
        userId: opts.userId,
        actorUserId: opts.actorUserId,
        idempotencyKey: opts.idempotencyKey,
      },
    });
    logger.error('admin.user.gdpr_erase_with_cascade.enqueue_failed', {
      userId: opts.userId,
      actorUserId: opts.actorUserId,
      idempotencyKey: opts.idempotencyKey,
      error: message,
    });
    return { enqueued: false, reason: `BullMQ enqueue failed: ${message}` };
  }
}

/**
 * S91 — THIRD admin-triggered orchestrator class clone. Performs the
 * synchronous Server Action validation + audit + Sentry breadcrumb, then
 * enqueues a BullMQ GDPR-erasure cascade job for the regulated-data effects.
 *
 * Pre-condition (NEW S91 element 2): users.deletedAt MUST be set (the S89
 * soft-delete must have already run). The UI suppresses the GDPR-erase
 * button when deletedAt IS NULL; this is the server-side defense.
 *
 * S92 back-fill: all 4 cascade effects are now ACTIVE per migration 0025
 * (chat_messages.deleted_at + agent_invocations.deleted_at columns added).
 * The S91 element 5 defensive schema-gap omission is closed.
 */
export async function gdprEraseUserWithCascadeAction(
  _prev: SerializedActionResult | null,
  formData: FormData
): Promise<SerializedActionResult> {
  return runGdprEraseUserWithCascade(formData);
}

// ===========================================================================
// S93 — Admin-initiated force-reauthentication (carry-52 closure as the
// OAuth-substrate analog of password-reset).
//
// Auth substrate is Google OAuth only (Phase 0). There is no password
// column on users and no email magic-link provider. The conventional
// password-reset shape is not implementable without first pioneering a
// different auth provider — substantial scope creep that doesn't fit a
// single session. The OAuth-substrate analog is "force the user back
// through Google sign-in on their next protected page load" — which is
// implemented here by stamping users.session_version_bumped_at to NOW().
// The node-runtime auth helpers (requireFounder / requireWorkflowAccess /
// the NEW requireSignedInUser) compare this value against the session's
// authTime (when the user signed in; lib/session-auth-time.ts) on every
// protected request — when bumped_at > authTime they redirect to
// /auth/signin?reauth=required.
//
// Pattern elements (clones S89 + S91):
//   - requireFounder gate (admin-only Server Action)
//   - SELF-PROTECTION: actor.id !== userId (S89 verbatim)
//   - FOUNDER-PROTECTION: row.role !== 'founder' OR row.id === actor.id
//     (S89 verbatim)
//   - PRE-CONDITION: user must be active (deletedAt IS NULL) — forcing
//     re-auth on a soft-deleted user is a no-op since the soft-delete
//     itself already blocks sign-in. Rejected via UserSoftDeletedForReauth-
//     Error.
//   - requestSource enum dropdown {security_incident, suspected_compromise,
//     ops_request, user_request, internal_offboarding} (S88+S89 friction
//     mechanism)
//   - requestReference >=4 chars trimmed (S88+S89 friction mechanism)
//   - NO type-to-confirm (session-revocation is reversible by the user
//     immediately re-authenticating via Google; bounded blast radius)
//   - audit_log defense-in-depth — INCLUDES userEmail (security forensic
//     trail); EXCLUDES name + role + image + emailVerified + googleSsoId +
//     createdAt
//   - Sentry breadcrumb at WARNING level (account-state mutation; affects
//     the user's active session)
// ===========================================================================

async function runForceReauth(formData: FormData): Promise<SerializedActionResult> {
  const sentryArea = 'admin.user.force_reauth';
  try {
    const founder = await requireFounder('/admin/users');
    const userId = coerceUserId(formData.get('userId'));

    // SELF-PROTECTION (inherits S89). Cheap predicate BEFORE the load query.
    // UI also suppresses the button when userId === founder.id.
    if (userId === founder.id) {
      throw new SelfDeleteForbiddenError(founder.id);
    }

    const requestSource = coerceReauthRequestSource(formData.get('requestSource'));
    const requestReference = coerceRequestReference(formData.get('requestReference'));

    // Load the row for FOUNDER-PROTECTION + pre-condition check + audit
    // payload hydration (userEmail) + previousBumpedAt capture.
    const row = await loadTargetUserGuarded(userId, founder, 'admin.user.force_reauth.load_row');

    // PRE-CONDITION (NEW S93 element). users.deletedAt MUST be null (the
    // user must be active). Forcing re-auth on a soft-deleted user is a
    // no-op — sign-in is already blocked by requireFounder/requireStaff-
    // User/requireSignedInUser checking deletedAt. UI suppresses the button
    // when deletedAt IS NOT NULL; this is the server-side defense for
    // crafted POSTs.
    if (row.deletedAt !== null) {
      throw new UserSoftDeletedForReauthError(userId);
    }

    const userEmail = row.email;
    const previousBumpedAt = row.sessionVersionBumpedAt;
    const previousBumpedAtIso = previousBumpedAt !== null ? previousBumpedAt.toISOString() : null;
    const now = new Date();
    const newBumpedAtIso = now.toISOString();

    try {
      await adminScopedQuery('admin.user.force_reauth.persist', async () =>
        db
          .update(users)
          .set({ sessionVersionBumpedAt: now, updatedAt: now })
          .where(eq(users.id, userId))
      );
    } catch (helperErr) {
      const cause = helperErr instanceof Error ? helperErr.message : undefined;
      throw new ForceReauthUpdateFailedError(userId, cause);
    }

    await auditLog({
      actionType: 'admin.user.force_reauth.initiated',
      actorUserId: founder.id,
      targetType: 'user',
      targetId: userId,
      payload: {
        transitionKind: 'force_reauth',
        userId,
        userEmail,
        previousBumpedAt: previousBumpedAtIso,
        newBumpedAt: newBumpedAtIso,
        requestSource,
        requestReference,
        requestedByUserId: founder.id,
      },
      auditReason: `Admin (${founder.email}) force_reauth user ${userId} (source=${requestSource}; previousBumpedAt=${previousBumpedAtIso ?? 'never'} → newBumpedAt=${newBumpedAtIso})`,
    });

    logger.info('admin.user.force_reauth.initiated', {
      userId,
      actorUserId: founder.id,
      previousBumpedAt: previousBumpedAtIso,
      newBumpedAt: newBumpedAtIso,
      requestSource,
    });

    // Sentry breadcrumb at WARNING level per S87+S89+S91 codification
    // (account-state mutation; affects the user's active session). Message
    // names the enforcement choke point in plain text so admins reviewing
    // breadcrumbs see how revocation actually takes effect.
    Sentry.addBreadcrumb({
      category: 'admin.user',
      level: 'warning',
      message: `admin.user.force_reauth.initiated userId=${userId} actor=${founder.email} requestSource=${requestSource} previousBumpedAt=${previousBumpedAtIso ?? 'never'} newBumpedAt=${newBumpedAtIso} — outstanding JWTs are invalidated on the user's next protected-route request (auth helpers compare users.session_version_bumped_at against the session's authTime + redirect to /auth/signin?reauth=required on mismatch). A new sign-in stamps authTime > bumped_at and access is restored immediately.`,
      data: {
        userId,
        actorUserId: founder.id,
        previousBumpedAt: previousBumpedAtIso,
        newBumpedAt: newBumpedAtIso,
        requestSource,
      },
    });

    revalidatePath(REVALIDATE_LIST);
    revalidatePath(`/admin/users/${userId}`);

    return {
      ok: true,
      kind: 'force_reauth',
      userId,
      userEmail,
      previousBumpedAt: previousBumpedAtIso,
      newBumpedAt: newBumpedAtIso,
      requestSource,
      message: `User #${userId} (${userEmail}) — outstanding JWTs INVALIDATED (recorded basis: ${requestSource}). User is redirected to Google sign-in on next protected page load; access restores immediately after re-auth.`,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: sentryArea } });
    return toActionError(err);
  }
}

/**
 * S93 — admin-initiated force-reauthentication. SECOND data point for the
 * S89 [US] user-scoped mutation sub-class (was ONE-validated; this DOUBLES
 * to TWO). Closes carry-52 as the OAuth-substrate analog to the conventional
 * password-reset action.
 */
export async function forceReauthAction(
  _prev: SerializedActionResult | null,
  formData: FormData
): Promise<SerializedActionResult> {
  return runForceReauth(formData);
}

// ===========================================================================
// S100 — Admin force-disable 2FA (carry-93 closure).
//
// THIRD data point for the S89 [US] user-scoped mutation sub-class (S89
// soft-delete = 1, S93 force-reauth = 2, S100 force-disable-2FA = 3 —
// triggers the rule-of-three precursor for the sub-class). LOAD-BEARING
// support escape hatch: the S99 disable-2FA self-service form routes users
// to "contact support" when recovery codes are exhausted AND the authenticator
// is unavailable — admin force-disables here.
//
// 4-step idempotent disable sequence (clones the S99 confirmDisableTwoFactor-
// Action sequence with the second-factor verify REMOVED — admin presence IS
// the gate):
//
//   1. disableActiveUser2faSecretByUserId (sets disabled_at on the active row)
//   2. deleteUnusedRecoveryCodesByUserId (DELETE WHERE used_at IS NULL)
//   3. UPDATE users SET two_factor_enabled_at = NULL,
//                       session_version_bumped_at = NOW(),  ← (4) merged here
//                       updatedAt = NOW()
//
// Pre-conditions (server-side; UI also suppresses the button):
//   - founder gate (requireFounder)
//   - SELF-PROTECTION: actor.id !== userId (inherits S89)
//   - FOUNDER-PROTECTION: row.role !== 'founder' OR row.id === actor.id (inherits S89)
//   - target NOT soft-deleted (UserSoftDeletedFor2faDisableError)
//   - target IS enrolled in 2FA (users.two_factor_enabled_at IS NOT NULL)
//
// Type-to-confirm: form's `typeConfirm` field MUST match the subject user's
// email VERBATIM (S89+S91 type-to-confirm precedent). Server-side defense vs
// crafted POSTs; UI also disables the submit button when the input doesn't
// match.
//
// Audit row payload (S88+S89+S91+S93 codification — extends the legal/
// compliance layer to a 5th regulated regime: account-security 2FA-disable):
// INCLUDES userEmail + previousTwoFactorEnabledAt + deletedRecoveryCodes +
// requestSource + requestReference + requestedByUserId. EXCLUDES name + role
// + image + emailVerified + googleSsoId + createdAt + any 2FA secret material.
//
// SAME-SESSION-PRESERVATION (S99 codification) does NOT apply: admin operates
// on a DIFFERENT user's session. The session_version_bumped_at update bumps
// the SUBJECT's row, not the admin's, so admin stays signed in (admin's JWT
// iat is unaffected).
// ===========================================================================

async function runAdminForceDisable2fa(formData: FormData): Promise<SerializedActionResult> {
  const sentryArea = 'admin.user.force_disable_2fa';
  try {
    const founder = await requireFounder('/admin/users');
    const userId = coerceUserId(formData.get('userId'));

    if (userId === founder.id) {
      throw new SelfDeleteForbiddenError(founder.id);
    }

    const requestSource = coerceAdminForceDisable2faRequestSource(formData.get('requestSource'));
    const requestReference = coerceRequestReference(formData.get('requestReference'));
    const typeConfirmRaw = formData.get('typeConfirm');

    const row = await loadTargetUserGuarded(
      userId,
      founder,
      'admin.user.force_disable_2fa.load_row'
    );

    if (row.deletedAt !== null) {
      throw new UserSoftDeletedFor2faDisableError(userId);
    }

    if (row.twoFactorEnabledAt === null) {
      throw new UserNotEnrolledIn2faError(userId);
    }

    // Type-to-confirm — case-sensitive exact match against subject email.
    // Done AFTER loading the row (no DB round-trip wasted on early checks).
    if (!typedConfirmMatches(typeConfirmRaw, row.email)) {
      throw new AdminForceDisable2faTypeConfirmMismatchError();
    }

    const userEmail = row.email;
    const previousTwoFactorEnabledAt = row.twoFactorEnabledAt;
    const previousTwoFactorEnabledAtIso = previousTwoFactorEnabledAt.toISOString();
    const now = new Date();

    // Synchronous .started audit row BEFORE any mutation — forensic trail
    // captures the intent even if a subsequent step fails.
    await auditLog({
      actionType: 'admin.user.force_disable_2fa.started',
      actorUserId: founder.id,
      targetType: 'user',
      targetId: userId,
      payload: {
        transitionKind: 'admin_force_disable_2fa',
        userId,
        userEmail,
        previousTwoFactorEnabledAt: previousTwoFactorEnabledAtIso,
        requestSource,
        requestReference,
        requestedByUserId: founder.id,
      },
      auditReason: `Admin (${founder.email}) force-disable 2FA started for user ${userId} (source=${requestSource})`,
    });

    // Step 1 — disable the active secret.
    const disableOutcome = await disableActiveUser2faSecretByUserId({
      userId,
      disabledAt: now,
    });
    if (!disableOutcome.ok) {
      const underlying =
        disableOutcome.error instanceof Error
          ? disableOutcome.error.message
          : String(disableOutcome.error);
      throw new AdminForceDisable2faStepFailedError(userId, 'disable_secret', underlying);
    }

    // Step 2 — drop unused recovery codes.
    const deleteOutcome = await deleteUnusedRecoveryCodesByUserId(userId);
    if (!deleteOutcome.ok) {
      const underlying =
        deleteOutcome.error instanceof Error
          ? deleteOutcome.error.message
          : String(deleteOutcome.error);
      throw new AdminForceDisable2faStepFailedError(
        userId,
        'delete_unused_recovery_codes',
        underlying
      );
    }
    const deletedRecoveryCodes = deleteOutcome.deletedRows;

    // Step 3 — S102 — hard-delete ALL webauthn credentials (both active +
    // soft-deleted) per Q8 sign-off. Codifies "admin force-disable clears
    // ALL 2FA methods, not just TOTP". The deletion is method-agnostic;
    // the existing requestSource enum is reused (no new admin-side enum).
    const deleteWebauthnOutcome = await deleteAllWebauthnCredentialsByUserId(userId);
    if (!deleteWebauthnOutcome.ok) {
      const underlying =
        deleteWebauthnOutcome.error instanceof Error
          ? deleteWebauthnOutcome.error.message
          : String(deleteWebauthnOutcome.error);
      throw new AdminForceDisable2faStepFailedError(
        userId,
        'delete_webauthn_credentials',
        underlying
      );
    }
    const deletedWebauthnCredentials = deleteWebauthnOutcome.deletedRows;

    // Step 4 — S103 — hard-delete ALL trusted-device rows (both active +
    // soft-deleted). Extends the S102 5-step sequence to 6-step. Codifies
    // "admin force-disable scrubs ALL 2FA-class members" at N=3 (TOTP +
    // WebAuthn + Trusted-device). The deletion is method-agnostic; the
    // existing requestSource enum is reused.
    const deleteTrustedDevicesOutcome = await deleteAllTrustedDevicesByUserId(userId);
    if (!deleteTrustedDevicesOutcome.ok) {
      const underlying =
        deleteTrustedDevicesOutcome.error instanceof Error
          ? deleteTrustedDevicesOutcome.error.message
          : String(deleteTrustedDevicesOutcome.error);
      throw new AdminForceDisable2faStepFailedError(userId, 'delete_trusted_devices', underlying);
    }
    const deletedTrustedDevices = deleteTrustedDevicesOutcome.deletedRows;

    // Step 5 — S105 — hard-delete ALL push subscription rows (both active +
    // soft-deleted). Extends the S103 6-step sequence to 7-step. Codifies
    // "admin force-disable scrubs ALL 2FA-class members" at N=4 — PRODUCTION-
    // CANONICAL (TOTP + WebAuthn + Trusted-device + Push). The deletion is
    // method-agnostic; the existing requestSource enum is reused.
    const deletePushOutcome = await deleteAllPushSubscriptionsByUserId(userId);
    if (!deletePushOutcome.ok) {
      const underlying =
        deletePushOutcome.error instanceof Error
          ? deletePushOutcome.error.message
          : String(deletePushOutcome.error);
      throw new AdminForceDisable2faStepFailedError(
        userId,
        'delete_push_subscriptions',
        underlying
      );
    }
    const deletedPushSubscriptions = deletePushOutcome.deletedRows;

    // Step 6 — S113 — hard-delete ALL user_2fa_email_otp_secrets rows
    // (pending + consumed + expired). Extends the S105 7-step sequence to
    // 8-step. Codifies "admin force-disable scrubs ALL 2FA-class members"
    // at N=5 — FUNCTIONAL CLOSURE (TOTP + WebAuthn + Trusted-device + Push +
    // Email-OTP). The deletion is method-agnostic; the existing requestSource
    // enum is reused.
    const deleteEmailOtpOutcome = await deleteAllEmailOtpCodesByUserId(userId);
    if (!deleteEmailOtpOutcome.ok) {
      const underlying =
        deleteEmailOtpOutcome.error instanceof Error
          ? deleteEmailOtpOutcome.error.message
          : String(deleteEmailOtpOutcome.error);
      throw new AdminForceDisable2faStepFailedError(userId, 'delete_email_otp_codes', underlying);
    }
    const deletedEmailOtpCodes = deleteEmailOtpOutcome.deletedRows;

    // Steps 7+8 — flip enabled_at + bump session_version (in one UPDATE so
    // the two writes commit atomically; even if PM2 kills mid-action, the
    // user is either fully 2-factor-enabled OR fully disabled with a bumped
    // session — never the half-state where enabled_at is null but the user's
    // existing JWTs remain valid).
    try {
      await adminScopedQuery('admin.user.force_disable_2fa.flip_and_bump', async () =>
        db
          .update(users)
          .set({
            twoFactorEnabledAt: null,
            sessionVersionBumpedAt: now,
            updatedAt: now,
          })
          .where(eq(users.id, userId))
      );
    } catch (err) {
      const underlying = err instanceof Error ? err.message : String(err);
      throw new AdminForceDisable2faStepFailedError(userId, 'flip_and_bump', underlying);
    }

    // Completed audit row — pairs with .started via userId + occurrence
    // proximity. INCLUDES deletedRecoveryCodes + deletedWebauthnCredentials
    // + deletedTrustedDevices + deletedPushSubscriptions counts for the
    // forensic trail.
    await auditLog({
      actionType: 'admin.user.force_disable_2fa.completed',
      actorUserId: founder.id,
      targetType: 'user',
      targetId: userId,
      payload: {
        transitionKind: 'admin_force_disable_2fa',
        userId,
        userEmail,
        previousTwoFactorEnabledAt: previousTwoFactorEnabledAtIso,
        deletedRecoveryCodes,
        deletedWebauthnCredentials,
        deletedTrustedDevices,
        deletedPushSubscriptions,
        deletedEmailOtpCodes,
        disabledSecretRows: disableOutcome.disabledRows,
        requestSource,
        requestReference,
        requestedByUserId: founder.id,
      },
      auditReason: `Admin (${founder.email}) force-disable 2FA completed for user ${userId} (source=${requestSource}; deletedRecoveryCodes=${deletedRecoveryCodes}; deletedWebauthnCredentials=${deletedWebauthnCredentials}; deletedTrustedDevices=${deletedTrustedDevices}; deletedPushSubscriptions=${deletedPushSubscriptions}; deletedEmailOtpCodes=${deletedEmailOtpCodes})`,
    });

    logger.info('admin.user.force_disable_2fa.completed', {
      userId,
      actorUserId: founder.id,
      previousTwoFactorEnabledAt: previousTwoFactorEnabledAtIso,
      deletedRecoveryCodes,
      disabledSecretRows: disableOutcome.disabledRows,
      requestSource,
    });

    // Sentry breadcrumb at WARNING level per S87+S89+S91+S93 codification
    // (account-security mutation — drops the user from 2-factor to 1-factor).
    // Message names the enforcement choke point in plain text.
    Sentry.addBreadcrumb({
      category: 'admin.user',
      level: 'warning',
      message: `admin.user.force_disable_2fa.completed userId=${userId} actor=${founder.email} requestSource=${requestSource} previousTwoFactorEnabledAt=${previousTwoFactorEnabledAtIso} deletedRecoveryCodes=${deletedRecoveryCodes} — user is now 1-factor (Google OAuth only). Outstanding JWTs are invalidated on next protected-route request (session_version_bumped_at was bumped to NOW()). The user re-enrolls in 2FA from /account/security/2fa/enroll after signing in again.`,
      data: {
        userId,
        actorUserId: founder.id,
        previousTwoFactorEnabledAt: previousTwoFactorEnabledAtIso,
        deletedRecoveryCodes,
        requestSource,
      },
    });

    revalidatePath(REVALIDATE_LIST);
    revalidatePath(`/admin/users/${userId}`);

    return {
      ok: true,
      kind: 'admin_force_disable_2fa',
      userId,
      userEmail,
      previousTwoFactorEnabledAt: previousTwoFactorEnabledAtIso,
      deletedRecoveryCodes,
      requestSource,
      message: `User #${userId} (${userEmail}) — 2FA DISABLED (recorded basis: ${requestSource}; ${deletedRecoveryCodes} unused recovery codes dropped). Outstanding JWTs invalidated; user must re-authenticate via Google. Re-enrollment is via /account/security/2fa/enroll after sign-in.`,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: sentryArea } });
    return toActionError(err);
  }
}

/**
 * S100 — admin-initiated force-disable 2FA. THIRD data point for the S89
 * [US] user-scoped mutation sub-class (after S89 soft-delete + S93 force-
 * reauth). Closes carry-93 (LOAD-BEARING after S99 — the disable-form's
 * "contact support" block routes here).
 */
export async function adminForceDisable2faAction(
  _prev: SerializedActionResult | null,
  formData: FormData
): Promise<SerializedActionResult> {
  return runAdminForceDisable2fa(formData);
}

// ===========================================================================
// S299 — TEAM SET-PASSWORD path (the last code blocker before credentials
// login can go live for the staff team). Founder-gated Server Action that
// STAGES a bcrypt password in `user_credentials` for a Google-only team
// member (no credential row today). The credential write goes through the
// EXACT same `upsertUserCredentialBcrypt` single-writer the PE-3 reset flow
// uses (no fork); validation = the reset policy verbatim (lives in the pure
// `setUserPasswordCore`); per-IP rate-limit is defense-in-depth over the
// requireFounder gate.
//
// DELIBERATE divergences from the destructive [US] mutations:
//   - NO `CREDENTIALS_LOGIN_ENABLED` gate on the write — staging is
//     meaningful while dormant (it just writes the row, exactly like the
//     bulk migration); login stays Google-only until the founder-gated flip.
//   - NO self-protection — a founder setting their OWN password is a primary
//     use case (zero out-of-band transmission). FOUNDER-protection is kept
//     (can't set a DIFFERENT founder's password).
//   - NO session bump — setting a password is ADDITIVE; it must not
//     invalidate the target's live Google sessions. The orthogonal
//     "revoke sessions" need is served by the existing force-reauth action.
//
// Audit payload (S88 class): actor + target email + credentialCreated +
// tokens-expired + the live flag state. NEVER the password or the hash.
// ===========================================================================

async function runAdminSetUserPassword(formData: FormData): Promise<SerializedActionResult> {
  const sentryArea = 'admin.user.set_password';
  try {
    const founder = await requireFounder('/admin/users');
    const userId = coerceUserId(formData.get('userId'));

    // Load the row for FOUNDER-PROTECTION + type-to-confirm + audit hydration.
    const row = await loadTargetUserGuarded(
      userId,
      founder,
      'admin.user.set_password.load_row',
      SetPasswordFounderForbiddenError
    );

    // TYPE-TO-CONFIRM — subject email verbatim. Prevents handing a working
    // password to the wrong account (S100 precedent). Done AFTER the load (no
    // DB round-trip wasted on early checks).
    const typeConfirmRaw = formData.get('typeConfirm');
    if (!typedConfirmMatches(typeConfirmRaw, row.email)) {
      throw new SetPasswordTypeConfirmMismatchError();
    }

    // PER-IP rate limit (defense-in-depth over requireFounder; fail-open —
    // requireFounder is the absolute control). Caps a hijacked admin session.
    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const ipOutcome = await checkPerIpRateLimit({
      surface: 'admin_set_password',
      xForwardedFor: xff,
    });
    if (!ipOutcome.ok && ipOutcome.kind === 'limited') {
      throw new SetPasswordRateLimitedError(ipOutcome.retryAfterSeconds);
    }

    // Stage the password via the pure core + the shared single-writer. NO flag
    // gate (staging is meaningful while dormant). NO session bump (additive).
    const outcome = await setUserPasswordCore(
      {
        userId,
        password: formData.get('password'),
        passwordConfirm: formData.get('passwordConfirm'),
      },
      {
        hashPassword: hashPasswordBcrypt,
        upsertCredential: upsertUserCredentialBcrypt,
        // Invalidate ALL outstanding reset tokens (excludeTokenId=0 → no real
        // token has id 0) so a previously-mailed link can't override the set.
        expireResetTokens: ({ userId: uid, now }) =>
          expireOutstandingAccountSecurityTokensForUser({
            userId: uid,
            kind: CREDENTIALS_PASSWORD_RESET_TOKEN_KIND,
            excludeTokenId: 0,
            now,
          }),
        now: () => new Date(),
      }
    );

    if (!outcome.ok) {
      if (outcome.kind === 'validation') {
        throw new InvalidPasswordError(outcome.message);
      }
      throw new SetPasswordPersistFailedError();
    }

    const credentialsLoginEnabled = isCredentialsLoginEnabled();
    const userEmail = row.email;

    // Audit (S88 — NO password / hash material; userId + email + counters only).
    await auditLog({
      actionType: 'admin.user.set_password.completed',
      actorUserId: founder.id,
      targetType: 'user',
      targetId: userId,
      payload: {
        transitionKind: 'admin_set_password',
        userId,
        userEmail,
        credentialCreated: outcome.created,
        outstandingResetTokensExpired: outcome.outstandingResetTokensExpired,
        credentialsLoginEnabled,
        requestedByUserId: founder.id,
      },
      auditReason: `Admin (${founder.email}) set password for user ${userId} (${
        outcome.created ? 'created' : 'rotated'
      }; credentialsLoginEnabled=${credentialsLoginEnabled})`,
    });

    logger.info('admin.user.set_password.completed', {
      userId,
      actorUserId: founder.id,
      credentialCreated: outcome.created,
      credentialsLoginEnabled,
    });

    // Sentry breadcrumb at WARNING level (credential-state mutation). Names the
    // dormant-vs-live state in plain text so the operator sees what was staged.
    Sentry.addBreadcrumb({
      category: 'admin.user',
      level: 'warning',
      message: `admin.user.set_password.completed userId=${userId} actor=${founder.email} created=${outcome.created} credentialsLoginEnabled=${credentialsLoginEnabled} — staged a bcrypt credential via the shared upsertUserCredentialBcrypt writer. NO session bump (additive). Outstanding password-reset tokens invalidated=${outcome.outstandingResetTokensExpired ?? 'n/a'}. ${
        credentialsLoginEnabled
          ? 'Credentials login is ON — the user can sign in with email + password now.'
          : 'Credentials login is OFF (dormant) — the row is staged + inert until CREDENTIALS_LOGIN_ENABLED is flipped.'
      }`,
      data: {
        userId,
        actorUserId: founder.id,
        credentialCreated: outcome.created,
        credentialsLoginEnabled,
      },
    });

    revalidatePath(REVALIDATE_LIST);
    revalidatePath(`/admin/users/${userId}`);

    return {
      ok: true,
      kind: 'admin_set_password',
      userId,
      userEmail,
      credentialCreated: outcome.created,
      outstandingResetTokensExpired: outcome.outstandingResetTokensExpired,
      credentialsLoginEnabled,
      message: `Password ${outcome.created ? 'SET' : 'ROTATED'} for user #${userId} (${userEmail}).${
        credentialsLoginEnabled
          ? ' They can sign in with email + password now.'
          : ' Credentials login is currently OFF — the password is staged and will work once it is enabled.'
      }`,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: sentryArea } });
    return toActionError(err);
  }
}

/**
 * S299 — founder-gated admin set-password. Stages a bcrypt credential for a
 * Google-only team member so they can use the DORMANT credentials login once
 * the founder flips CREDENTIALS_LOGIN_ENABLED. Reuses the shared
 * upsertUserCredentialBcrypt single-writer + the PE-3 validation policy.
 */
export async function adminSetUserPasswordAction(
  _prev: SerializedActionResult | null,
  formData: FormData
): Promise<SerializedActionResult> {
  return runAdminSetUserPassword(formData);
}
