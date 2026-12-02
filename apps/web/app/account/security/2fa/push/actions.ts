/**
 * apps/web/app/account/security/2fa/push/actions.ts
 *
 * S105 — Server Actions for the user-facing push notification 2FA surface.
 * FOURTH member of the S98 2FA enrollment class (TOTP S98 + WebAuthn S102 +
 * Trusted-device S103 + Push S105) — promotes the class abstraction to
 * PRODUCTION-CANONICAL at N=4. Shape clones the S102 webauthn actions.ts
 * verbatim with push-specific primitives swapped in.
 *
 * Four defense layers per S97 USER-SELF-SERVICE SECURITY-ACTION SURFACE
 * CLASS codification: requireSignedInUser + Turnstile + per-userId rate-
 * limit (per-key) + email-confirm (for disable) + audit_log.
 *
 * Challenge storage (stateless — S105 codification):
 *   The matchNumber emitted by generatePushChallengeAction is HMAC-signed
 *   into an HTTP-only cookie scoped to /api/auth/push-verify (matches the
 *   S102 webauthn challenge cookie pattern). The verify route reads the
 *   cookie + validates the HMAC + compares tappedNumber to the stored
 *   matchNumber. NO DB write for the challenge phase — the AUTH_SECRET
 *   serves as the cryptographic root. Codified NUMBER_MATCHING_SERVER_
 *   STORAGE FOOTGUN — the HMAC-signed cookie IS the server-side store.
 *
 * Number-matching defense (S105 canonical — codified PUSH_FATIGUE_FOOTGUN):
 *   Server emits 1 matchNumber + 2 decoys; SW renders 3 buttons; user taps
 *   the matching number → POST to /api/auth/push-verify → server compares
 *   to cookie. Mismatch → reject + audit row + rate-limit increment.
 */

'use server';

import { cookies, headers } from 'next/headers';
import * as Sentry from '@sentry/nextjs';

import { clearTwoFactorGate, renewSessionAuthTime } from '@/lib/session-updates';
import { auditLog } from '@/lib/audit-log';
import {
  currentVerifiedUserId,
  pendingSignInUserId,
  requireSignedInUser,
} from '@/lib/auth-helpers';
import {
  checkPushEnrollVerifyRateLimit,
  checkPushSignInVerifyRateLimit,
} from '@/lib/rate-limit/push-rate-limit';
import {
  signPushChallengeCookie,
  verifyPushChallengeCookie,
  PUSH_CHALLENGE_COOKIE_NAME,
  PUSH_CHALLENGE_COOKIE_PATH,
  PUSH_CHALLENGE_TTL_SECONDS,
  PUSH_TEST_CHALLENGE_COOKIE_NAME,
  PUSH_TEST_CHALLENGE_COOKIE_PATH,
  PUSH_TEST_CHALLENGE_TTL_SECONDS,
} from '@/lib/push-challenge-cookie';
import {
  MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER,
  PUSH_AUDIT_ACTIONS,
  base64UrlToBytes,
  buildNumberMatchingPayload,
  bytesToBase64Url,
  computeAccountSecurityTokenExpiry,
  generateAccountSecurityToken,
  generateMatchNumberChallenge,
  hashAccountSecurityToken,
  logger,
  sendPushToSubscription,
  truncateClientIp,
} from '@client/shared';
import {
  countActivePushSubscriptionsByUserId,
  countActiveTrustedDevicesByUserId,
  countActiveWebauthnCredentialsByUserId,
  findPushSubscriptionById,
  insertAccountSecurityToken,
  insertPushSubscription,
  listActivePushSubscriptionsByUserId,
  loadActiveUser2faSecretByUserId,
  markPushSubscriptionConfirmed,
  redeemAccountSecurityTokenByHash,
  softDeletePushSubscriptionById,
  softDeletePushSubscriptionByEndpoint,
  touchPushSubscriptionLastUsedAt,
} from '@client/db';

import {
  PushDisableConfirmTokenExpiredError,
  PushDisableConfirmTokenNotFoundError,
  PushDisableEmailSendFailedError,
  PushEnrollInvalidPayloadError,
  PushEnrollPersistFailedError,
  PushMaxSubscriptionsReachedError,
  PushNotSignedInError,
  PushRateLimitedError,
  PushSignInChallengeExpiredError,
  PushSignInChallengeNotFoundError,
  PushSignInNotEnrolledError,
  PushSignInNumberMismatchError,
  PushSignInVerifyFailedError,
  PushSubscriptionNotFoundError,
  PushTestChallengeExpiredError,
  PushTestChallengeNotFoundError,
  PushTestNumberMismatchError,
  PushTestSendFailedError,
  PushTurnstileMissingTokenError,
  PushTurnstileVerificationFailedError,
  type SerializedCheckPushTestStatusResult,
  type SerializedConfirmDisablePushSubscriptionResult,
  type SerializedEnrollPushSubscriptionResult,
  type SerializedGeneratePushChallengeResult,
  type SerializedGeneratePushTestChallengeResult,
  type SerializedRequestDisablePushSubscriptionResult,
  type SerializedVerifyPushAtSignInResult,
  type SerializedVerifyPushTestAtEnrollmentResult,
} from './_lib/action-types';
import { sendPushDisableConfirmEmail } from './_lib/send-push-disable-confirm-email';
import { makeActionErrorMapper } from '@/lib/action-errors';

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const ENROLL_TURNSTILE_ACTION = 'push_enroll';
const DISABLE_REQUEST_TURNSTILE_ACTION = 'push_disable_request';

// ---------------------------------------------------------------------------
// Enrollment — INSERT after pushManager.subscribe() succeeds
// ---------------------------------------------------------------------------

export async function enrollPushSubscriptionAction(
  _prev: SerializedEnrollPushSubscriptionResult | undefined,
  formData: FormData
): Promise<SerializedEnrollPushSubscriptionResult> {
  try {
    const user = await requireSignedInUser('/account/security/2fa/push/enroll');

    const turnstileToken = formData.get('cf-turnstile-response');
    if (typeof turnstileToken !== 'string' || turnstileToken.trim().length === 0) {
      throw new PushTurnstileMissingTokenError();
    }
    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const remoteIp = xff?.split(',')[0]?.trim();
    await verifyTurnstileOrThrow({
      token: turnstileToken,
      remoteIp,
      expectedAction: ENROLL_TURNSTILE_ACTION,
    });

    const rateOutcome = await checkPushEnrollVerifyRateLimit({ userId: user.id });
    if (!rateOutcome.ok && rateOutcome.kind === 'limited') {
      throw new PushRateLimitedError(rateOutcome.retryAfterSeconds);
    }

    const endpoint = formData.get('endpoint');
    const p256dhB64 = formData.get('p256dh');
    const authB64 = formData.get('auth');
    const deviceNameRaw = formData.get('device_name');
    const userAgentRaw = formData.get('user_agent');
    if (typeof endpoint !== 'string' || endpoint.length === 0) {
      throw new PushEnrollInvalidPayloadError('endpoint missing');
    }
    if (typeof p256dhB64 !== 'string' || p256dhB64.length === 0) {
      throw new PushEnrollInvalidPayloadError('p256dh key missing');
    }
    if (typeof authB64 !== 'string' || authB64.length === 0) {
      throw new PushEnrollInvalidPayloadError('auth key missing');
    }

    // Defense — re-check the cap immediately before INSERT to prevent a
    // race where two concurrent enrollments slip past the per-options cap.
    const currentCount = await countActivePushSubscriptionsByUserId(user.id);
    if (currentCount >= MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER) {
      throw new PushMaxSubscriptionsReachedError(MAX_ACTIVE_PUSH_SUBSCRIPTIONS_PER_USER);
    }

    const trimmedDeviceName =
      typeof deviceNameRaw === 'string' && deviceNameRaw.trim().length > 0
        ? deviceNameRaw.trim().slice(0, 100)
        : null;
    const trimmedUserAgent =
      typeof userAgentRaw === 'string' && userAgentRaw.trim().length > 0
        ? userAgentRaw.trim().slice(0, 500)
        : null;

    const now = new Date();
    const p256dhKey = base64UrlToBytes(p256dhB64);
    const authKey = base64UrlToBytes(authB64);

    const insertOutcome = await insertPushSubscription({
      userId: user.id,
      endpoint,
      p256dhKey,
      authKey,
      deviceName: trimmedDeviceName,
      userAgent: trimmedUserAgent,
      issuedAt: now,
    });
    if (!insertOutcome.ok) {
      throw new PushEnrollPersistFailedError(
        insertOutcome.error instanceof Error ? insertOutcome.error.message : undefined
      );
    }

    const truncatedIp = truncateClientIp(xff);
    await auditLog({
      actionType: PUSH_AUDIT_ACTIONS.enrolled,
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      payload: {
        userId: user.id,
        userEmail: user.email,
        subscriptionId: insertOutcome.id,
        deviceName: trimmedDeviceName,
        truncatedIp,
        enrolledAt: now.toISOString(),
      },
      auditReason: `User ${user.email} enrolled push subscription (${trimmedDeviceName ?? 'unnamed'})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.two_factor_push',
      level: 'info',
      message: `user.two_factor_push.enrolled userId=${user.id} deviceName=${trimmedDeviceName ?? 'unnamed'}`,
      data: { userId: user.id, subscriptionId: insertOutcome.id },
    });

    logger.info('user.two_factor_push.enrolled', {
      user_id: user.id,
      subscription_id: insertOutcome.id,
      device_name: trimmedDeviceName,
    });

    return {
      ok: true,
      kind: 'enrollment_completed',
      subscriptionId: insertOutcome.id,
      deviceName: trimmedDeviceName ?? 'unnamed',
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor_push.enroll' } });
    return toEnrollError(err);
  }
}

// ---------------------------------------------------------------------------
// Sign-in — generate challenge + send pushes to all active subscriptions
// ---------------------------------------------------------------------------

export async function generatePushChallengeAction(
  _prev: SerializedGeneratePushChallengeResult | undefined,
  _formData: FormData
): Promise<SerializedGeneratePushChallengeResult> {
  try {
    const userId = await pendingSignInUserId();
    if (userId === null) throw new PushNotSignedInError();

    const subscriptions = await listActivePushSubscriptionsByUserId(userId);
    if (subscriptions.length === 0) {
      throw new PushSignInNotEnrolledError();
    }

    // Generate the challenge: 1 matchNumber + 2 decoys.
    const { matchNumber, choices } = generateMatchNumberChallenge();
    const generated = generateAccountSecurityToken();
    const expiresAt = new Date(Date.now() + PUSH_CHALLENGE_TTL_SECONDS * 1000);

    // HMAC-sign the {userId, matchNumber, challengeToken, exp} envelope into
    // the cookie. The cookie is the server-side store per S105 codification.
    const cookieValue = await signPushChallengeCookie({
      userId,
      matchNumber,
      challengeTokenHash: generated.hash,
      expiresAtMs: expiresAt.getTime(),
    });

    const cookieStore = await cookies();
    cookieStore.set(PUSH_CHALLENGE_COOKIE_NAME, cookieValue, {
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      maxAge: PUSH_CHALLENGE_TTL_SECONDS,
      path: PUSH_CHALLENGE_COOKIE_PATH,
    });

    // Send push to ALL active subscriptions (so the user sees the prompt on
    // whichever device they have to hand). Per-subscription 410 Gone branch
    // soft-deletes that row + continues with the rest.
    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const truncatedIp = truncateClientIp(xff);
    const userAgent = headerList.get('user-agent') ?? null;

    const deviceLabel = parseDeviceLabelFromUA(userAgent);
    const locationLabel = truncatedIp ?? 'unknown location';

    const payload = buildNumberMatchingPayload({
      title: 'Sign-in attempt — Client Portal',
      body: `Tap ${matchNumber} to approve. Device: ${deviceLabel}. Location: ${locationLabel}.`,
      matchNumber,
      choices,
      challengeToken: generated.plaintext,
    });

    let anyOk = false;
    for (const sub of subscriptions) {
      const result = await sendPushToSubscription({
        subscription: {
          endpoint: sub.endpoint,
          p256dhBase64Url: bytesToBase64Url(sub.p256dhKey),
          authBase64Url: bytesToBase64Url(sub.authKey),
        },
        payload,
        ttlSeconds: 60,
        urgency: 'high',
      });

      if (result.ok) {
        anyOk = true;
      } else if (result.kind === 'subscription_expired') {
        // 410_GONE_SUBSCRIPTION_EXPIRED FOOTGUN — soft-delete the row.
        await softDeletePushSubscriptionByEndpoint({
          endpoint: sub.endpoint,
          disabledAt: new Date(),
        });
        await auditLog({
          actionType: PUSH_AUDIT_ACTIONS.subscription_expired,
          actorUserId: userId,
          targetType: 'user',
          targetId: userId,
          payload: { userId, subscriptionId: sub.id },
          auditReason: `Push subscription ${sub.id} expired (410 Gone)`,
        });
      } else {
        Sentry.captureMessage(
          `push send failed userId=${userId} subscriptionId=${sub.id} kind=${result.kind}`,
          'warning'
        );
      }
    }

    if (!anyOk) {
      throw new PushSignInVerifyFailedError('no subscription accepted the push');
    }

    await auditLog({
      actionType: PUSH_AUDIT_ACTIONS.signin_challenge_sent,
      actorUserId: userId,
      targetType: 'user',
      targetId: userId,
      payload: {
        userId,
        truncatedIp,
        subscriptionCount: subscriptions.length,
      },
      auditReason: `Push sign-in challenge sent to user ${userId} (${subscriptions.length} subscriptions)`,
    });

    return {
      ok: true,
      kind: 'challenge_sent',
      matchNumber,
      challengeToken: generated.plaintext,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor_push.challenge' } });
    return toChallengeError(err);
  }
}

// ---------------------------------------------------------------------------
// Sign-in — verify the tappedNumber against the HMAC-signed cookie
// ---------------------------------------------------------------------------

export interface VerifyPushAtSignInInput {
  /** The numeric value the user tapped in the SW's notification UI. */
  tappedNumber: number;
  /** The plaintext challenge token included in the push payload (the SW
   *  echoes it back so the server can correlate the tap with the challenge). */
  challengeTokenPlaintext: string;
}

/**
 * Verify path called by the /api/auth/push-verify route handler after the SW
 * POSTs the user's tap. Not a Server Action (no FormData / form context) —
 * pure async function.
 */
export async function verifyPushAtSignInPath(
  input: VerifyPushAtSignInInput
): Promise<SerializedVerifyPushAtSignInResult> {
  try {
    const userId = await pendingSignInUserId();
    if (userId === null) throw new PushNotSignedInError();

    const rateOutcome = await checkPushSignInVerifyRateLimit({ userId });
    if (!rateOutcome.ok && rateOutcome.kind === 'limited') {
      throw new PushRateLimitedError(rateOutcome.retryAfterSeconds);
    }

    const cookieStore = await cookies();
    const cookieRaw = cookieStore.get(PUSH_CHALLENGE_COOKIE_NAME);
    if (!cookieRaw || cookieRaw.value.length === 0) {
      throw new PushSignInChallengeNotFoundError();
    }

    const verifyOutcome = await verifyPushChallengeCookie(cookieRaw.value);
    if (verifyOutcome.kind === 'invalid') {
      cookieStore.delete(PUSH_CHALLENGE_COOKIE_NAME);
      throw new PushSignInChallengeNotFoundError();
    }
    if (verifyOutcome.kind === 'expired') {
      cookieStore.delete(PUSH_CHALLENGE_COOKIE_NAME);
      throw new PushSignInChallengeExpiredError();
    }
    if (verifyOutcome.payload.userId !== userId) {
      // Cross-user replay — defensive.
      cookieStore.delete(PUSH_CHALLENGE_COOKIE_NAME);
      throw new PushSignInChallengeNotFoundError();
    }

    const submittedHash = hashAccountSecurityToken(input.challengeTokenPlaintext);
    if (submittedHash !== verifyOutcome.payload.challengeTokenHash) {
      cookieStore.delete(PUSH_CHALLENGE_COOKIE_NAME);
      throw new PushSignInChallengeNotFoundError();
    }

    if (input.tappedNumber !== verifyOutcome.payload.matchNumber) {
      // Number mismatch — load-bearing anti-fatigue defense fires here.
      await auditLog({
        actionType: PUSH_AUDIT_ACTIONS.signin_verify_mismatch,
        actorUserId: userId,
        targetType: 'user',
        targetId: userId,
        payload: {
          userId,
          submittedNumber: input.tappedNumber,
        },
        auditReason: `User ${userId} push verify NUMBER MISMATCH (possible push-fatigue attack)`,
      });
      Sentry.captureMessage(
        `user.two_factor_push.signin_verify_mismatch userId=${userId}`,
        'warning'
      );
      cookieStore.delete(PUSH_CHALLENGE_COOKIE_NAME);
      throw new PushSignInNumberMismatchError();
    }

    // SUCCESS — clear cookie + flip 2FA flag + touch last_used_at.
    cookieStore.delete(PUSH_CHALLENGE_COOKIE_NAME);

    const now = new Date();
    const { auth } = await import('@/auth');
    try {
      await clearTwoFactorGate();
    } catch (err) {
      Sentry.captureException(err, {
        tags: { area: 'user.two_factor_push.unstable_update_failed' },
        extra: { userId },
      });
    }
    // Suppress unused-var lint by referencing auth via a no-op (kept for
    // future expansion + parity with webauthn pattern).
    void auth;

    // Touch the most recently used subscription. For simplicity at S105 we
    // don't know which subscription delivered the tap; we just touch all
    // active subscriptions. This is bounded by MAX_ACTIVE_PUSH_SUBSCRIPTIONS_
    // PER_USER = 5 so the I/O is small.
    const subs = await listActivePushSubscriptionsByUserId(userId);
    for (const sub of subs) {
      await touchPushSubscriptionLastUsedAt({ id: sub.id, usedAt: now });
    }

    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const truncatedIp = truncateClientIp(xff);

    await auditLog({
      actionType: PUSH_AUDIT_ACTIONS.signin_verified,
      actorUserId: userId,
      targetType: 'user',
      targetId: userId,
      payload: {
        userId,
        truncatedIp,
        verifiedAt: now.toISOString(),
      },
      auditReason: `User ${userId} push verify OK`,
    });

    Sentry.addBreadcrumb({
      category: 'user.two_factor_push',
      level: 'info',
      message: `user.two_factor_push.signin_verified userId=${userId}`,
      data: { userId },
    });

    logger.info('user.two_factor_push.signin_verified', { user_id: userId });

    return { ok: true, kind: 'push_verified' };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor_push.signin.verify' } });
    return toVerifyError(err);
  }
}

// ---------------------------------------------------------------------------
// Per-subscription disable — request phase (S95 GET-confirm + POST-redeem)
// ---------------------------------------------------------------------------

export async function requestDisablePushSubscriptionAction(
  _prev: SerializedRequestDisablePushSubscriptionResult | undefined,
  formData: FormData
): Promise<SerializedRequestDisablePushSubscriptionResult> {
  try {
    const user = await requireSignedInUser('/account/security');

    const subscriptionIdRaw = formData.get('subscription_id');
    const subscriptionId = typeof subscriptionIdRaw === 'string' ? Number(subscriptionIdRaw) : NaN;
    if (!Number.isFinite(subscriptionId) || subscriptionId <= 0) {
      throw new PushSubscriptionNotFoundError();
    }

    const turnstileToken = formData.get('cf-turnstile-response');
    if (typeof turnstileToken !== 'string' || turnstileToken.trim().length === 0) {
      throw new PushTurnstileMissingTokenError();
    }
    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const requestedIp = truncateClientIp(xff);
    const remoteIp = xff?.split(',')[0]?.trim();
    await verifyTurnstileOrThrow({
      token: turnstileToken,
      remoteIp,
      expectedAction: DISABLE_REQUEST_TURNSTILE_ACTION,
    });

    // Pre-condition: the subscription must exist + belong to the requesting user.
    const subscription = await findPushSubscriptionById(subscriptionId);
    if (!subscription || subscription.userId !== user.id) {
      throw new PushSubscriptionNotFoundError();
    }

    // Discriminate: per-subscription vs full-disable based on remaining
    // active subscriptions AND TOTP/WebAuthn enrollment state.
    const otherActive = await countActivePushSubscriptionsByUserId(user.id);
    const remainingAfterRemoval = Math.max(0, otherActive - 1);
    const totp = await loadActiveUser2faSecretByUserId(user.id);
    const totpEnrolled = totp.status === 'active';
    const webauthnCount = await countActiveWebauthnCredentialsByUserId(user.id);
    const trustedDeviceCount = await countActiveTrustedDevicesByUserId(user.id);
    // Full-disable when: this is the last push subscription AND no TOTP AND
    // no WebAuthn AND no trusted device (i.e. push is the only 2FA factor).
    const isLastFactor =
      remainingAfterRemoval === 0 &&
      !totpEnrolled &&
      webauthnCount === 0 &&
      trustedDeviceCount === 0;
    const tokenKind: 'push_disable_subscription' | 'push_disable_full' = isLastFactor
      ? 'push_disable_full'
      : 'push_disable_subscription';

    const now = new Date();
    const expiresAt = computeAccountSecurityTokenExpiry(now);
    const generated = generateAccountSecurityToken();

    const insertOutcome = await insertAccountSecurityToken({
      hash: generated.hash,
      userId: user.id,
      kind: tokenKind,
      requestSource: 'self_service',
      requestedIp,
      issuedAt: now,
      expiresAt,
    });
    if (!insertOutcome.ok) {
      throw new PushDisableEmailSendFailedError(
        insertOutcome.error instanceof Error ? insertOutcome.error.message : undefined
      );
    }
    const tokenId = insertOutcome.id;

    await sendPushDisableConfirmEmail({
      userId: user.id,
      userEmail: user.email,
      userName: user.name,
      subscriptionId,
      deviceName: subscription.deviceName ?? 'unnamed',
      tokenKind,
      confirmTokenPlaintext: generated.plaintext,
      expiresAt,
      requestedIp,
    });

    await auditLog({
      actionType: PUSH_AUDIT_ACTIONS.disable_requested,
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      payload: {
        userId: user.id,
        subscriptionId,
        deviceName: subscription.deviceName,
        tokenKind,
        accountSecurityTokenId: tokenId,
        requestedIp,
        expiresAt: expiresAt.toISOString(),
      },
      auditReason: `User ${user.email} requested push subscription disable (${subscription.deviceName ?? 'unnamed'}; kind=${tokenKind})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.two_factor_push',
      level: 'info',
      message: `user.two_factor_push.disable_requested userId=${user.id} kind=${tokenKind}`,
    });

    return {
      ok: true,
      kind: 'request_sent',
      expiresAt: expiresAt.toISOString(),
      tokenKind,
    };
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor_push.disable_request' },
    });
    return toRequestDisableError(err);
  }
}

// ---------------------------------------------------------------------------
// Per-subscription disable — confirm phase (redeem + soft-delete)
// ---------------------------------------------------------------------------

export async function confirmDisablePushSubscriptionAction(
  _prev: SerializedConfirmDisablePushSubscriptionResult | undefined,
  formData: FormData
): Promise<SerializedConfirmDisablePushSubscriptionResult> {
  try {
    const tokenRaw = formData.get('token');
    const subscriptionIdRaw = formData.get('subscription_id');
    if (typeof tokenRaw !== 'string' || tokenRaw.trim().length === 0) {
      throw new PushDisableConfirmTokenNotFoundError();
    }
    const subscriptionId = typeof subscriptionIdRaw === 'string' ? Number(subscriptionIdRaw) : NaN;
    if (!Number.isFinite(subscriptionId) || subscriptionId <= 0) {
      throw new PushDisableConfirmTokenNotFoundError();
    }

    const plaintext = tokenRaw.trim();
    const hash = hashAccountSecurityToken(plaintext);

    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const truncatedIp = truncateClientIp(xff);

    const now = new Date();
    // Weakening 2FA from an emailed link also needs the owner's own fully
    // verified session: possession of the mailbox alone must not be enough.
    const sessionUserId = await currentVerifiedUserId();
    if (sessionUserId === null) throw new PushDisableConfirmTokenNotFoundError();

    const outcome = await redeemAccountSecurityTokenByHash({
      hash,
      redeemedAt: now,
      redeemedIp: truncatedIp,
    });

    if (outcome.kind === 'not_found') throw new PushDisableConfirmTokenNotFoundError();
    if (outcome.kind === 'expired')
      throw new PushDisableConfirmTokenExpiredError(outcome.token.expiresAt);

    const token = outcome.token;
    if (token.kind !== 'push_disable_subscription' && token.kind !== 'push_disable_full') {
      throw new PushDisableConfirmTokenNotFoundError();
    }
    if (token.userId !== sessionUserId) throw new PushDisableConfirmTokenNotFoundError();

    if (outcome.kind === 'already_redeemed') {
      return { ok: true, kind: 'push_disable_already_confirmed' };
    }

    const subscription = await findPushSubscriptionById(subscriptionId);
    if (!subscription || subscription.userId !== token.userId) {
      throw new PushSubscriptionNotFoundError();
    }

    const deleteOutcome = await softDeletePushSubscriptionById({
      id: subscription.id,
      userId: token.userId,
      disabledAt: now,
    });
    if (!deleteOutcome.ok) {
      throw new PushEnrollPersistFailedError(
        deleteOutcome.error instanceof Error ? deleteOutcome.error.message : undefined
      );
    }

    const remainingCount = await countActivePushSubscriptionsByUserId(token.userId);

    // Full-disable branch: token kind says we should also clear flags + bump
    // session_version.
    let isFullDisable = false;
    if (token.kind === 'push_disable_full' && remainingCount === 0) {
      // Defensively re-check that no other 2FA method remains active.
      const totp = await loadActiveUser2faSecretByUserId(token.userId);
      const webauthnCount = await countActiveWebauthnCredentialsByUserId(token.userId);
      const trustedDeviceCount = await countActiveTrustedDevicesByUserId(token.userId);
      if (totp.status !== 'active' && webauthnCount === 0 && trustedDeviceCount === 0) {
        const { db, eq, users, deleteAllTrustedDevicesByUserId } = await import('@client/db');
        await db
          .update(users)
          .set({
            twoFactorEnabledAt: null,
            sessionVersionBumpedAt: now,
            updatedAt: now,
          })
          .where(eq(users.id, token.userId));
        // Codifies "all-methods-cleared" at N=4 (TOTP + WebAuthn + Trusted-
        // device + Push). Defensive — should be already empty per the
        // pre-condition checks above; the helpers are idempotent.
        await deleteAllTrustedDevicesByUserId(token.userId);
        try {
          await renewSessionAuthTime(token.userId);
        } catch (err) {
          Sentry.captureException(err, {
            tags: { area: 'user.two_factor_push.disable_confirm.unstable_update_failed' },
            extra: { userId: token.userId },
          });
        }
        isFullDisable = true;
      }
    }

    await auditLog({
      actionType: PUSH_AUDIT_ACTIONS.disabled,
      actorUserId: token.userId,
      targetType: 'user',
      targetId: token.userId,
      payload: {
        userId: token.userId,
        subscriptionId: subscription.id,
        deviceName: subscription.deviceName,
        accountSecurityTokenId: token.id,
        tokenKind: token.kind,
        remainingCount,
        fullDisable: isFullDisable,
        truncatedIp,
        disabledAt: now.toISOString(),
      },
      auditReason: `User ${token.userId} disabled push subscription via email-confirm (${subscription.deviceName ?? 'unnamed'}; remaining=${remainingCount}; fullDisable=${isFullDisable})`,
    });

    logger.info('user.two_factor_push.disabled_via_email_confirm', {
      user_id: token.userId,
      subscription_id: subscription.id,
      account_security_token_id: token.id,
      token_kind: token.kind,
      remaining_count: remainingCount,
      full_disable: isFullDisable,
    });

    return {
      ok: true,
      kind: isFullDisable ? 'push_full_disable_confirmed' : 'push_subscription_disabled',
      remainingCount,
    };
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor_push.disable_confirm' },
    });
    return toConfirmDisableError(err);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseDeviceLabelFromUA(userAgent: string | null): string {
  if (!userAgent) return 'unknown device';
  // Tiny inline UA sniff for the notification body — full parsing happens at
  // enrollment via the shared trusted-device helper. We only need a label.
  const isMac = /Macintosh/i.test(userAgent);
  const isWindows = /Windows/i.test(userAgent);
  const isLinux = /Linux/i.test(userAgent) && !/Android/i.test(userAgent);
  const isAndroid = /Android/i.test(userAgent);
  const isIos = /iPhone|iPad/i.test(userAgent);
  const isChrome = /Chrome\//i.test(userAgent) && !/Edg\//i.test(userAgent);
  const isFirefox = /Firefox\//i.test(userAgent);
  const isSafari = /Safari\//i.test(userAgent) && !/Chrome\//i.test(userAgent);
  const isEdge = /Edg\//i.test(userAgent);

  const browser = isChrome
    ? 'Chrome'
    : isFirefox
      ? 'Firefox'
      : isEdge
        ? 'Edge'
        : isSafari
          ? 'Safari'
          : 'browser';
  const os = isMac
    ? 'macOS'
    : isWindows
      ? 'Windows'
      : isLinux
        ? 'Linux'
        : isAndroid
          ? 'Android'
          : isIos
            ? 'iOS'
            : 'unknown';
  return `${browser} on ${os}`;
}

async function verifyTurnstileOrThrow(opts: {
  token: string;
  remoteIp: string | undefined;
  expectedAction: string;
}): Promise<void> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    throw new PushTurnstileVerificationFailedError(['secret-not-configured']);
  }
  const params = new URLSearchParams();
  params.set('secret', secret);
  params.set('response', opts.token);
  if (opts.remoteIp) params.set('remoteip', opts.remoteIp);

  let body: { success: boolean; ['error-codes']?: string[]; action?: string };
  try {
    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    body = await res.json();
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'push_turnstile_verify_fetch' } });
    throw new PushTurnstileVerificationFailedError(['verify-fetch-failed']);
  }
  if (!body.success) {
    throw new PushTurnstileVerificationFailedError(body['error-codes'] ?? []);
  }
  if (body.action && body.action !== opts.expectedAction) {
    throw new PushTurnstileVerificationFailedError(['action-mismatch']);
  }
}

const toEnrollError = makeActionErrorMapper(
  [
    PushTurnstileMissingTokenError,
    PushTurnstileVerificationFailedError,
    PushRateLimitedError,
    PushNotSignedInError,
    PushEnrollInvalidPayloadError,
    PushEnrollPersistFailedError,
    PushMaxSubscriptionsReachedError,
  ],
  {
    name: 'PushEnrollUnknownError',
    message: 'Could not enroll the push subscription. Please try again.',
  }
);

const toChallengeError = makeActionErrorMapper(
  [PushNotSignedInError, PushSignInNotEnrolledError, PushSignInVerifyFailedError],
  {
    name: 'PushChallengeUnknownError',
    message: 'Could not start the push challenge. Please try again.',
  }
);

const toVerifyError = makeActionErrorMapper(
  [
    PushNotSignedInError,
    PushRateLimitedError,
    PushSignInChallengeNotFoundError,
    PushSignInChallengeExpiredError,
    PushSignInNumberMismatchError,
    PushSignInVerifyFailedError,
  ],
  {
    name: 'PushVerifyUnknownError',
    message: 'Could not verify the push response. Please try again.',
  }
);

const toRequestDisableError = makeActionErrorMapper(
  [
    PushTurnstileMissingTokenError,
    PushTurnstileVerificationFailedError,
    PushRateLimitedError,
    PushNotSignedInError,
    PushSubscriptionNotFoundError,
    PushDisableEmailSendFailedError,
  ],
  {
    name: 'PushDisableRequestUnknownError',
    message: 'Could not start the push subscription removal. Please try again.',
  }
);

const toConfirmDisableError = makeActionErrorMapper(
  [
    PushDisableConfirmTokenNotFoundError,
    PushDisableConfirmTokenExpiredError,
    PushSubscriptionNotFoundError,
    PushEnrollPersistFailedError,
  ],
  {
    name: 'PushDisableConfirmUnknownError',
    message: 'Could not complete the push subscription removal. Please try the link again.',
  }
);

// ---------------------------------------------------------------------------
// S107 — Test-push at enrollment time
//
// generatePushTestChallengeAction
//   Called by the enroll-push-client.tsx "waiting for tap" state machine
//   immediately after enrollPushSubscriptionAction returns ok+subscriptionId.
//   Mints a {matchNumber, choices} challenge, signs an HMAC cookie scoped to
//   /api/auth/push-test-verify, and sends a single push to the just-enrolled
//   subscription with kind='enrollment_test'. SHARES the existing push-
//   enroll-verify per-userId rate-limit budget (TEST-PUSH-RATE-LIMIT-SHARED-
//   NAMESPACE FOOTGUN — codified at S107) so a "enroll then test-flood"
//   attack still hits the same 5/hour ceiling.
//
// verifyPushTestAtEnrollmentAction
//   Called by /api/auth/push-test-verify route handler. Verifies the
//   tappedNumber against the HMAC-signed cookie + flips confirmed_at on the
//   subscription row via markPushSubscriptionConfirmed. NOT a Server Action
//   (no FormData / form context) — pure async function exported for the
//   route handler.
// ---------------------------------------------------------------------------

export async function generatePushTestChallengeAction(
  _prev: SerializedGeneratePushTestChallengeResult | undefined,
  formData: FormData
): Promise<SerializedGeneratePushTestChallengeResult> {
  try {
    const user = await requireSignedInUser('/account/security/2fa/push/enroll');

    const subscriptionIdRaw = formData.get('subscription_id');
    const subscriptionId = typeof subscriptionIdRaw === 'string' ? Number(subscriptionIdRaw) : NaN;
    if (!Number.isFinite(subscriptionId) || subscriptionId <= 0) {
      throw new PushSubscriptionNotFoundError();
    }

    // Share the enroll-verify rate-limit budget (Q3 sign-off; codified
    // TEST-PUSH-RATE-LIMIT-SHARED-NAMESPACE FOOTGUN — DELEGATE-PROLIFERATION
    // dodged per S104 rule-of-five canonical lock-in).
    const rateOutcome = await checkPushEnrollVerifyRateLimit({ userId: user.id });
    if (!rateOutcome.ok && rateOutcome.kind === 'limited') {
      throw new PushRateLimitedError(rateOutcome.retryAfterSeconds);
    }

    const subscription = await findPushSubscriptionById(subscriptionId);
    if (!subscription || subscription.userId !== user.id || subscription.disabledAt !== null) {
      // Collapse missing / cross-user / disabled into one outcome — never
      // reveal which case.
      throw new PushSubscriptionNotFoundError();
    }

    const { matchNumber, choices } = generateMatchNumberChallenge();
    const generated = generateAccountSecurityToken();
    const expiresAt = new Date(Date.now() + PUSH_TEST_CHALLENGE_TTL_SECONDS * 1000);

    const cookieValue = await signPushChallengeCookie({
      userId: user.id,
      matchNumber,
      challengeTokenHash: generated.hash,
      expiresAtMs: expiresAt.getTime(),
    });

    const cookieStore = await cookies();
    cookieStore.set(PUSH_TEST_CHALLENGE_COOKIE_NAME, cookieValue, {
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      maxAge: PUSH_TEST_CHALLENGE_TTL_SECONDS,
      path: PUSH_TEST_CHALLENGE_COOKIE_PATH,
    });

    const payload = buildNumberMatchingPayload({
      kind: 'enrollment_test',
      title: 'Test notification — Client Portal',
      body: `Tap ${matchNumber} to confirm push notifications are working.`,
      matchNumber,
      choices,
      challengeToken: generated.plaintext,
    });

    const sendResult = await sendPushToSubscription({
      subscription: {
        endpoint: subscription.endpoint,
        p256dhBase64Url: bytesToBase64Url(subscription.p256dhKey),
        authBase64Url: bytesToBase64Url(subscription.authKey),
      },
      payload,
      ttlSeconds: 60,
      urgency: 'high',
    });

    if (!sendResult.ok) {
      if (sendResult.kind === 'subscription_expired') {
        await softDeletePushSubscriptionByEndpoint({
          endpoint: subscription.endpoint,
          disabledAt: new Date(),
        });
      }
      throw new PushTestSendFailedError(sendResult.kind);
    }

    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const truncatedIp = truncateClientIp(xff);

    // KEY-MATERIAL-LOGGING FOOTGUN (S106) — payload MUST exclude the
    // matchNumber + cookie value. Log only id-shaped values + truncated IP.
    await auditLog({
      actionType: PUSH_AUDIT_ACTIONS.enrollment_test_challenge_sent,
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      payload: {
        userId: user.id,
        subscriptionId,
        truncatedIp,
      },
      auditReason: `User ${user.id} test-push challenge sent (subscription ${subscriptionId})`,
    });

    return {
      ok: true,
      kind: 'enrollment_test_challenge_sent',
      matchNumber,
      challengeToken: generated.plaintext,
      subscriptionId,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor_push.enrollment_test.send' } });
    return toGenerateTestChallengeError(err);
  }
}

export interface VerifyPushTestAtEnrollmentInput {
  tappedNumber: number;
  challengeTokenPlaintext: string;
  subscriptionId: number;
}

export async function verifyPushTestAtEnrollmentAction(
  input: VerifyPushTestAtEnrollmentInput
): Promise<SerializedVerifyPushTestAtEnrollmentResult> {
  try {
    // Enrollment happens after sign-in: a fully verified session is required
    // (non-redirecting form — this is called from a route handler).
    const userId = await currentVerifiedUserId();
    if (userId === null) throw new PushNotSignedInError();

    // Share enroll-verify rate-limit budget (Q3).
    const rateOutcome = await checkPushEnrollVerifyRateLimit({ userId });
    if (!rateOutcome.ok && rateOutcome.kind === 'limited') {
      throw new PushRateLimitedError(rateOutcome.retryAfterSeconds);
    }

    const cookieStore = await cookies();
    const cookieRaw = cookieStore.get(PUSH_TEST_CHALLENGE_COOKIE_NAME);
    if (!cookieRaw || cookieRaw.value.length === 0) {
      throw new PushTestChallengeNotFoundError();
    }

    const verifyOutcome = await verifyPushChallengeCookie(cookieRaw.value);
    if (verifyOutcome.kind === 'invalid') {
      cookieStore.delete(PUSH_TEST_CHALLENGE_COOKIE_NAME);
      throw new PushTestChallengeNotFoundError();
    }
    if (verifyOutcome.kind === 'expired') {
      cookieStore.delete(PUSH_TEST_CHALLENGE_COOKIE_NAME);
      throw new PushTestChallengeExpiredError();
    }
    if (verifyOutcome.payload.userId !== userId) {
      cookieStore.delete(PUSH_TEST_CHALLENGE_COOKIE_NAME);
      throw new PushTestChallengeNotFoundError();
    }

    const submittedHash = hashAccountSecurityToken(input.challengeTokenPlaintext);
    if (submittedHash !== verifyOutcome.payload.challengeTokenHash) {
      cookieStore.delete(PUSH_TEST_CHALLENGE_COOKIE_NAME);
      throw new PushTestChallengeNotFoundError();
    }

    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const truncatedIp = truncateClientIp(xff);

    if (input.tappedNumber !== verifyOutcome.payload.matchNumber) {
      await auditLog({
        actionType: PUSH_AUDIT_ACTIONS.enrollment_test_mismatch,
        actorUserId: userId,
        targetType: 'user',
        targetId: userId,
        payload: {
          userId,
          subscriptionId: input.subscriptionId,
          truncatedIp,
        },
        auditReason: `User ${userId} test-push NUMBER MISMATCH (subscription ${input.subscriptionId})`,
      });
      Sentry.captureMessage(
        `user.two_factor_push.enrollment_test_mismatch userId=${userId}`,
        'warning'
      );
      cookieStore.delete(PUSH_TEST_CHALLENGE_COOKIE_NAME);
      throw new PushTestNumberMismatchError();
    }

    // Match — clear cookie + mark the subscription confirmed.
    cookieStore.delete(PUSH_TEST_CHALLENGE_COOKIE_NAME);

    const now = new Date();
    const markResult = await markPushSubscriptionConfirmed({
      id: input.subscriptionId,
      userId,
      confirmedAt: now,
    });

    if (!markResult.ok) {
      throw new PushEnrollPersistFailedError(
        markResult.error instanceof Error ? markResult.error.message : undefined
      );
    }

    if (markResult.kind === 'not_found_or_cross_user_or_disabled') {
      // Cookie matched + token matched but the row is missing / cross-user /
      // disabled. Treat as not-found from the caller's perspective.
      throw new PushSubscriptionNotFoundError();
    }

    await auditLog({
      actionType: PUSH_AUDIT_ACTIONS.enrollment_test_confirmed,
      actorUserId: userId,
      targetType: 'user',
      targetId: userId,
      payload: {
        userId,
        subscriptionId: input.subscriptionId,
        truncatedIp,
        confirmedAt: now.toISOString(),
      },
      auditReason: `User ${userId} test-push CONFIRMED (subscription ${input.subscriptionId})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.two_factor_push',
      level: 'info',
      message: `user.two_factor_push.enrollment_test_confirmed userId=${userId} subscriptionId=${input.subscriptionId}`,
    });

    logger.info('user.two_factor_push.enrollment_test_confirmed', {
      user_id: userId,
      subscription_id: input.subscriptionId,
    });

    return {
      ok: true,
      kind: 'enrollment_test_confirmed',
      subscriptionId: input.subscriptionId,
    };
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor_push.enrollment_test.verify' },
    });
    return toVerifyTestEnrollmentError(err);
  }
}

export async function checkPushTestStatusAction(
  _prev: SerializedCheckPushTestStatusResult | undefined,
  formData: FormData
): Promise<SerializedCheckPushTestStatusResult> {
  try {
    const user = await requireSignedInUser('/account/security/2fa/push/enroll');
    const subscriptionIdRaw = formData.get('subscription_id');
    const subscriptionId = typeof subscriptionIdRaw === 'string' ? Number(subscriptionIdRaw) : NaN;
    if (!Number.isFinite(subscriptionId) || subscriptionId <= 0) {
      return { ok: true, kind: 'subscription_not_found' };
    }

    const subscription = await findPushSubscriptionById(subscriptionId);
    if (!subscription || subscription.userId !== user.id || subscription.disabledAt !== null) {
      return { ok: true, kind: 'subscription_not_found' };
    }

    if (subscription.confirmedAt !== null) {
      return { ok: true, kind: 'confirmed' };
    }
    return { ok: true, kind: 'pending' };
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.two_factor_push.enrollment_test.status' },
    });
    return {
      ok: false,
      name: 'PushTestStatusUnknownError',
      message: 'Could not check the test notification status.',
    };
  }
}

const toGenerateTestChallengeError = makeActionErrorMapper(
  [
    PushNotSignedInError,
    PushRateLimitedError,
    PushSubscriptionNotFoundError,
    PushTestSendFailedError,
  ],
  {
    name: 'PushTestChallengeUnknownError',
    message: 'Could not send the test notification. Please try again.',
  }
);

const toVerifyTestEnrollmentError = makeActionErrorMapper(
  [
    PushNotSignedInError,
    PushRateLimitedError,
    PushTestChallengeNotFoundError,
    PushTestChallengeExpiredError,
    PushTestNumberMismatchError,
    PushSubscriptionNotFoundError,
    PushEnrollPersistFailedError,
  ],
  {
    name: 'PushTestVerifyUnknownError',
    message: 'Could not verify the test notification. Please try again.',
  }
);
