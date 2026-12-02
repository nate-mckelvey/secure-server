/**
 * apps/web/app/account/security/2fa/push/_lib/action-types.ts
 *
 * S105 — typed errors + result shapes for the user-facing push 2FA surface.
 * FOURTH member of the S98 2FA enrollment class (TOTP S98 + WebAuthn S102 +
 * Trusted-device S103 + Push S105) — promotes the class abstraction to
 * PRODUCTION-CANONICAL at N=4. Clones the S102 webauthn _lib/action-types.ts
 * shape verbatim with push-specific error names.
 *
 * Shared across the push Server Action surfaces:
 *   - enrollPushSubscriptionAction              (cap + INSERT + test push)
 *   - generatePushChallengeAction               (sign-in: mint challenge + send)
 *   - verifyPushAtSignInAction                  (sign-in: validate tappedNumber
 *                                                 + flip flag + touch last_used_at)
 *   - requestDisablePushSubscriptionAction      (per-subscription email-confirm)
 *   - confirmDisablePushSubscriptionAction      (token redeem + soft-delete)
 */

// ---------------------------------------------------------------------------
// Errors — shared
// ---------------------------------------------------------------------------

export class PushTurnstileMissingTokenError extends Error {
  constructor() {
    super('Bot-protection token was missing. Please refresh the page and try again.');
    this.name = 'PushTurnstileMissingTokenError';
  }
}

export class PushTurnstileVerificationFailedError extends Error {
  constructor(public readonly errorCodes?: readonly string[]) {
    super('Bot-protection check failed. Please refresh the page and try again.');
    this.name = 'PushTurnstileVerificationFailedError';
  }
}

export class PushRateLimitedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `Too many push notification attempts. Please wait about ${Math.max(
        1,
        Math.round(retryAfterSeconds / 60)
      )} minute(s) before trying again.`
    );
    this.name = 'PushRateLimitedError';
  }
}

export class PushNotSignedInError extends Error {
  constructor() {
    super('Sign in is required to enroll or use push notifications.');
    this.name = 'PushNotSignedInError';
  }
}

// ---------------------------------------------------------------------------
// Errors — enrollment
// ---------------------------------------------------------------------------

export class PushEnrollInvalidPayloadError extends Error {
  constructor(reason: string) {
    super(`Enrollment payload was malformed: ${reason}`);
    this.name = 'PushEnrollInvalidPayloadError';
  }
}

export class PushEnrollPersistFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not save your push subscription. Please try again in a moment.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'PushEnrollPersistFailedError';
  }
}

export class PushMaxSubscriptionsReachedError extends Error {
  constructor(public readonly maxAllowed: number) {
    super(
      `You have reached the maximum of ${maxAllowed} active push subscriptions. ` +
        'Remove one before enrolling another.'
    );
    this.name = 'PushMaxSubscriptionsReachedError';
  }
}

export class PushTestSendFailedError extends Error {
  constructor(public readonly reason: string) {
    super(`Could not deliver the test push notification (${reason}).`);
    this.name = 'PushTestSendFailedError';
  }
}

// ---------------------------------------------------------------------------
// Errors — S107 test-push at enrollment time
// ---------------------------------------------------------------------------

export class PushTestChallengeExpiredError extends Error {
  constructor() {
    super('The test notification expired before you tapped it. Please try again.');
    this.name = 'PushTestChallengeExpiredError';
  }
}

export class PushTestChallengeNotFoundError extends Error {
  constructor() {
    super('The test notification was not found. Please restart the enrollment.');
    this.name = 'PushTestChallengeNotFoundError';
  }
}

export class PushTestNumberMismatchError extends Error {
  constructor() {
    super(
      "The number you tapped doesn't match the one on this screen. " +
        'Try the enrollment test again.'
    );
    this.name = 'PushTestNumberMismatchError';
  }
}

// ---------------------------------------------------------------------------
// Errors — sign-in
// ---------------------------------------------------------------------------

export class PushSignInNotEnrolledError extends Error {
  constructor() {
    super("You don't have a push subscription enrolled on this account.");
    this.name = 'PushSignInNotEnrolledError';
  }
}

export class PushSignInChallengeNotFoundError extends Error {
  constructor() {
    super('Sign-in challenge expired or not found. Please request a new one.');
    this.name = 'PushSignInChallengeNotFoundError';
  }
}

export class PushSignInChallengeExpiredError extends Error {
  constructor() {
    super('Sign-in challenge expired. Please request a new one.');
    this.name = 'PushSignInChallengeExpiredError';
  }
}

export class PushSignInNumberMismatchError extends Error {
  constructor() {
    super(
      "The number you tapped doesn't match the one on this screen. " +
        'Try requesting a new push challenge.'
    );
    this.name = 'PushSignInNumberMismatchError';
  }
}

export class PushSignInVerifyFailedError extends Error {
  constructor(public readonly reason: string) {
    super(
      "We couldn't verify the push response. " +
        'Please try again, or use an authenticator code / recovery code instead.'
    );
    this.name = 'PushSignInVerifyFailedError';
  }
}

// ---------------------------------------------------------------------------
// Errors — disable
// ---------------------------------------------------------------------------

export class PushSubscriptionNotFoundError extends Error {
  constructor() {
    super("That push subscription doesn't exist or has already been removed.");
    this.name = 'PushSubscriptionNotFoundError';
  }
}

export class PushDisableEmailSendFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not send the disable-push confirmation email. Please try again in a moment.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'PushDisableEmailSendFailedError';
  }
}

export class PushDisableConfirmTokenNotFoundError extends Error {
  constructor() {
    super('This confirmation link is invalid or has been removed.');
    this.name = 'PushDisableConfirmTokenNotFoundError';
  }
}

export class PushDisableConfirmTokenExpiredError extends Error {
  constructor(public readonly expiresAt: Date) {
    super(`This confirmation link expired on ${expiresAt.toISOString()}.`);
    this.name = 'PushDisableConfirmTokenExpiredError';
  }
}

// ---------------------------------------------------------------------------
// Result shapes
// ---------------------------------------------------------------------------

export interface EnrollPushSubscriptionOkResult {
  ok: true;
  kind: 'enrollment_completed';
  subscriptionId: number;
  deviceName: string;
}

export type SerializedEnrollPushSubscriptionResult =
  | EnrollPushSubscriptionOkResult
  | { ok: false; name: string; message: string };

export interface GeneratePushChallengeOkResult {
  ok: true;
  kind: 'challenge_sent';
  /** The matchNumber the user MUST see on the sign-in screen. The SW will
   *  display this in the notification body so the user can match. */
  matchNumber: number;
  /** Token correlating the SW-side tap with the server-side challenge. */
  challengeToken: string;
}

export type SerializedGeneratePushChallengeResult =
  | GeneratePushChallengeOkResult
  | { ok: false; name: string; message: string };

export interface VerifyPushAtSignInOkResult {
  ok: true;
  kind: 'push_verified';
}

export type SerializedVerifyPushAtSignInResult =
  | VerifyPushAtSignInOkResult
  | { ok: false; name: string; message: string };

export interface RequestDisablePushSubscriptionOkResult {
  ok: true;
  kind: 'request_sent';
  expiresAt: string;
  /** 'push_disable_subscription' for per-subscription; 'push_disable_full'
   *  for the last-subscription-with-no-other-2fa branch. */
  tokenKind: 'push_disable_subscription' | 'push_disable_full';
}

export type SerializedRequestDisablePushSubscriptionResult =
  | RequestDisablePushSubscriptionOkResult
  | { ok: false; name: string; message: string };

export interface ConfirmDisablePushSubscriptionOkResult {
  ok: true;
  kind:
    | 'push_subscription_disabled'
    | 'push_full_disable_confirmed'
    | 'push_disable_already_confirmed';
  remainingCount?: number;
}

export type SerializedConfirmDisablePushSubscriptionResult =
  | ConfirmDisablePushSubscriptionOkResult
  | { ok: false; name: string; message: string };

// ---------------------------------------------------------------------------
// S107 — Result shapes for the test-push-at-enrollment round-trip
// ---------------------------------------------------------------------------

export interface GeneratePushTestChallengeOkResult {
  ok: true;
  kind: 'enrollment_test_challenge_sent';
  /** The matchNumber the user must see on the enroll screen + tap on the
   *  device's push notification UI. */
  matchNumber: number;
  /** Token correlating the SW-side tap with the server-side challenge. */
  challengeToken: string;
  /** Subscription id the test push was sent to (the just-enrolled one). */
  subscriptionId: number;
}

export type SerializedGeneratePushTestChallengeResult =
  | GeneratePushTestChallengeOkResult
  | { ok: false; name: string; message: string };

export interface VerifyPushTestAtEnrollmentOkResult {
  ok: true;
  kind: 'enrollment_test_confirmed' | 'enrollment_test_already_confirmed';
  subscriptionId: number;
}

export type SerializedVerifyPushTestAtEnrollmentResult =
  | VerifyPushTestAtEnrollmentOkResult
  | { ok: false; name: string; message: string };

/**
 * S107 — Polled by the enroll-push-client.tsx "waiting for tap" state to
 * discover whether the SW-side verify has landed yet. `pending` = not yet
 * confirmed (continue polling); `confirmed` = the row's confirmed_at is
 * non-null. The polling client gives up after a fixed timeout and surfaces
 * the documented "untested" state.
 */
export interface CheckPushTestStatusOkResult {
  ok: true;
  kind: 'pending' | 'confirmed' | 'subscription_not_found';
}

export type SerializedCheckPushTestStatusResult =
  | CheckPushTestStatusOkResult
  | { ok: false; name: string; message: string };
