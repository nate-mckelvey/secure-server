/**
 * apps/web/app/account/security/2fa/_lib/action-types.ts
 *
 * S98 — typed errors + result shapes for the user-facing TOTP 2FA surface.
 * Lives in a non-`'use server'` file because Next.js refuses to compile
 * `'use server'` files that export anything other than async functions.
 *
 * Shared across four Server Action surfaces:
 *   - `enrollTwoFactorAction`                (mint secret + return otpauth URI)
 *   - `verifyTwoFactorEnrollmentAction`      (verify code + persist + return recovery codes)
 *   - `verifyTwoFactorAtSignInAction`        (sign-in TOTP + recovery-code path)
 *   - `requestDisableTwoFactorAction`        (token-bearing email-confirm)
 *   - `confirmDisableTwoFactorAction`        (token redeem + flip flag + bump session)
 *   - `requestRegenerateRecoveryCodesAction` (token-bearing email-confirm)
 *   - `confirmRegenerateRecoveryCodesAction` (token redeem + delete + insert new batch)
 */

// ---------------------------------------------------------------------------
// Errors — shared
// ---------------------------------------------------------------------------

/**
 * Thrown when TOTP_ENCRYPTION_KEY env var is unset / malformed at the
 * moment the action attempts to encrypt or decrypt. Wraps the underlying
 * InvalidEncryptionKeyError from @client/shared/encryption. The action
 * layer surfaces a Sentry FATAL + this typed error to the user.
 */
export class TwoFactorMisconfiguredError extends Error {
  constructor(public readonly reason: string) {
    super(
      "Two-factor authentication isn't fully configured on this server. " +
        'Please contact support@example.com.'
    );
    this.name = 'TwoFactorMisconfiguredError';
  }
}

export class TurnstileVerificationFailedError extends Error {
  constructor(public readonly errorCodes?: readonly string[]) {
    super('Bot-protection check failed. Please refresh the page and try again.');
    this.name = 'TurnstileVerificationFailedError';
  }
}

export class TurnstileMissingTokenError extends Error {
  constructor() {
    super('Bot-protection token was missing. Please refresh the page and try again.');
    this.name = 'TurnstileMissingTokenError';
  }
}

export class TwoFactorRateLimitedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `Too many attempts. Please wait about ${Math.max(
        1,
        Math.round(retryAfterSeconds / 60)
      )} minute(s) before trying again.`
    );
    this.name = 'TwoFactorRateLimitedError';
  }
}

// ---------------------------------------------------------------------------
// Errors — enrollment
// ---------------------------------------------------------------------------

export class TwoFactorAlreadyEnrolledError extends Error {
  constructor() {
    super(
      'Two-factor authentication is already enabled on this account. ' +
        'Disable it first if you want to re-enroll.'
    );
    this.name = 'TwoFactorAlreadyEnrolledError';
  }
}

export class TwoFactorEnrollmentInvalidPayloadError extends Error {
  constructor(reason: string) {
    super(`Enrollment payload is invalid: ${reason}`);
    this.name = 'TwoFactorEnrollmentInvalidPayloadError';
  }
}

export class TwoFactorEnrollmentVerifyFailedError extends Error {
  constructor() {
    super("That code didn't match. Please check your authenticator app and try again.");
    this.name = 'TwoFactorEnrollmentVerifyFailedError';
  }
}

export class TwoFactorEnrollmentPersistFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not save your two-factor enrollment. Please try again in a moment.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'TwoFactorEnrollmentPersistFailedError';
  }
}

// ---------------------------------------------------------------------------
// Errors — sign-in verify
// ---------------------------------------------------------------------------

export class TwoFactorSignInNotEnrolledError extends Error {
  constructor() {
    super("Two-factor authentication isn't enabled on this account.");
    this.name = 'TwoFactorSignInNotEnrolledError';
  }
}

export class TwoFactorSignInVerifyFailedError extends Error {
  constructor() {
    super("That code didn't match. Please check your authenticator app or use a recovery code.");
    this.name = 'TwoFactorSignInVerifyFailedError';
  }
}

export class TwoFactorRecoveryCodeNotFoundError extends Error {
  constructor() {
    super(
      "That recovery code didn't match any active code on this account. " +
        'Use a different code, or sign in via your authenticator app.'
    );
    this.name = 'TwoFactorRecoveryCodeNotFoundError';
  }
}

export class TwoFactorRecoveryCodeAlreadyUsedError extends Error {
  constructor(public readonly previousUsedAt: Date) {
    super(
      `That recovery code was already used on ${previousUsedAt.toISOString()}. ` +
        'Each recovery code only works once.'
    );
    this.name = 'TwoFactorRecoveryCodeAlreadyUsedError';
  }
}

export class TwoFactorDecryptionFailedError extends Error {
  constructor(public readonly reason: string) {
    super(
      "We couldn't verify your two-factor secret on the server. " +
        'Please contact support@example.com (server-side decryption error).'
    );
    this.name = 'TwoFactorDecryptionFailedError';
  }
}

// ---------------------------------------------------------------------------
// Errors — disable + regenerate
// ---------------------------------------------------------------------------

export class TwoFactorNotEnrolledError extends Error {
  constructor() {
    super(
      "Two-factor authentication isn't enabled on this account, so there's nothing to disable / regenerate."
    );
    this.name = 'TwoFactorNotEnrolledError';
  }
}

export class TwoFactorDisableEmailSendFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not send the disable-2FA confirmation email. Please try again in a moment.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'TwoFactorDisableEmailSendFailedError';
  }
}

export class TwoFactorRegenerateEmailSendFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not send the regenerate-recovery-codes confirmation email. Please try again in a moment.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'TwoFactorRegenerateEmailSendFailedError';
  }
}

export class TwoFactorConfirmTokenNotFoundError extends Error {
  constructor() {
    super('This confirmation link is invalid or has been removed.');
    this.name = 'TwoFactorConfirmTokenNotFoundError';
  }
}

export class TwoFactorConfirmTokenExpiredError extends Error {
  constructor(public readonly expiresAt: Date) {
    super(`This confirmation link expired on ${expiresAt.toISOString()}.`);
    this.name = 'TwoFactorConfirmTokenExpiredError';
  }
}

export class TwoFactorMissingConfirmTokenError extends Error {
  constructor() {
    super('Confirmation token is required.');
    this.name = 'TwoFactorMissingConfirmTokenError';
  }
}

// ---------------------------------------------------------------------------
// Errors — S99 per-IP rate-limit (closes carries 89 + NEW disable/regenerate)
// ---------------------------------------------------------------------------

/**
 * S99 — Per-IP rate-limit guard on /auth/2fa POST verify. Closes carry-89.
 * Outer defense ring vs distributed brute-force across many userIds. Fail-
 * open on Redis-dormant per S97 codification.
 */
export class TwoFactorSignInPerIpRateLimitedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `Too many 2FA attempts from this network. Please wait about ${Math.max(
        1,
        Math.round(retryAfterSeconds / 60)
      )} minute(s) before trying again.`
    );
    this.name = 'TwoFactorSignInPerIpRateLimitedError';
  }
}

/**
 * S99 — Per-IP rate-limit guard on /account/security/2fa/disable/confirm
 * POST. Defense vs distributed attackers grabbing many disable tokens.
 * Fail-open on Redis-dormant per S97 codification.
 */
export class TwoFactorDisablePerIpRateLimitedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `Too many 2FA-disable attempts from this network. Please wait about ${Math.max(
        1,
        Math.round(retryAfterSeconds / 60)
      )} minute(s) before trying again.`
    );
    this.name = 'TwoFactorDisablePerIpRateLimitedError';
  }
}

/**
 * S99 — Per-IP rate-limit guard on /account/security/2fa/regenerate-codes/
 * confirm POST. Sibling of TwoFactorDisablePerIpRateLimitedError.
 */
export class TwoFactorRegeneratePerIpRateLimitedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `Too many regenerate-codes attempts from this network. Please wait about ${Math.max(
        1,
        Math.round(retryAfterSeconds / 60)
      )} minute(s) before trying again.`
    );
    this.name = 'TwoFactorRegeneratePerIpRateLimitedError';
  }
}

// ---------------------------------------------------------------------------
// Errors — S99 disable-2FA second-factor gate (NEW carry-95)
//
// Self-service disable now requires BOTH (a) email-confirm link proof AND
// (b) fresh second-factor proof (TOTP code or recovery code). Closes the
// loophole where a compromised email alone could disable 2FA. The
// support-link block when the user has no remaining recovery codes AND no
// authenticator access is the canonical UX (see confirm-disable-form.tsx).
// Per Q-batch sign-off: codifies "self-service disable always requires a
// working second factor."
// ---------------------------------------------------------------------------

export class TwoFactorDisableSecondFactorMissingError extends Error {
  constructor() {
    super('Please enter your authenticator code or a recovery code to confirm disabling 2FA.');
    this.name = 'TwoFactorDisableSecondFactorMissingError';
  }
}

export class TwoFactorDisableSecondFactorVerifyFailedError extends Error {
  constructor() {
    super(
      "That second-factor code didn't match. Disabling 2FA requires a working " +
        'second factor as well as the email confirmation. If you have neither, ' +
        'contact support@example.com for assistance.'
    );
    this.name = 'TwoFactorDisableSecondFactorVerifyFailedError';
  }
}

export class TwoFactorRecoveryCodeAlreadyUsedAtDisableError extends Error {
  constructor(public readonly previousUsedAt: Date) {
    super(
      `That recovery code was already used on ${previousUsedAt.toISOString()}. ` +
        'Each recovery code only works once. Try a different code, your authenticator, ' +
        'or contact support@example.com.'
    );
    this.name = 'TwoFactorRecoveryCodeAlreadyUsedAtDisableError';
  }
}

// ---------------------------------------------------------------------------
// Result shapes — enrollment
// ---------------------------------------------------------------------------

/** Result of `enrollTwoFactorAction` — secret is shown ONCE for the QR. */
export interface EnrollTwoFactorOkResult {
  ok: true;
  kind: 'enrolled_pending_verify';
  base32Secret: string;
  otpauthUri: string;
  accountEmail: string;
}

export type SerializedEnrollTwoFactorResult =
  | EnrollTwoFactorOkResult
  | { ok: false; name: string; message: string };

/** Result of `verifyTwoFactorEnrollmentAction` — recovery codes plaintext
 * is shown ONCE in the modal. */
export interface VerifyTwoFactorEnrollmentOkResult {
  ok: true;
  kind: 'enrollment_verified';
  recoveryCodes: string[]; // 10 plaintext codes — display ONCE in modal
}

export type SerializedVerifyTwoFactorEnrollmentResult =
  | VerifyTwoFactorEnrollmentOkResult
  | { ok: false; name: string; message: string };

// ---------------------------------------------------------------------------
// Result shapes — sign-in verify
// ---------------------------------------------------------------------------

export interface VerifyTwoFactorAtSignInOkResult {
  ok: true;
  kind: 'totp_verified' | 'recovery_code_used' | 'email_otp_verified';
  remainingRecoveryCodes?: number; // populated only on recovery_code_used
}

export type SerializedVerifyTwoFactorAtSignInResult =
  | VerifyTwoFactorAtSignInOkResult
  | { ok: false; name: string; message: string };

// ---------------------------------------------------------------------------
// Result shapes — disable + regenerate (request + confirm phases)
// ---------------------------------------------------------------------------

export interface DisableTwoFactorRequestedResult {
  ok: true;
  kind: 'disable_requested';
  expiresAt: string; // ISO
}

export type SerializedDisableTwoFactorRequestResult =
  | DisableTwoFactorRequestedResult
  | { ok: false; name: string; message: string };

export interface DisableTwoFactorConfirmedResult {
  ok: true;
  kind: 'disable_confirmed' | 'disable_already_confirmed';
  /** S99 — method that satisfied the second-factor gate on the just-disabled
   * branch. Absent on the already_confirmed branch (the prior redeem holds the
   * canonical record). */
  disableMethod?: 'totp' | 'recovery_code';
}

export type SerializedDisableTwoFactorConfirmResult =
  | DisableTwoFactorConfirmedResult
  | { ok: false; name: string; message: string };

export interface RegenerateRecoveryCodesRequestedResult {
  ok: true;
  kind: 'regenerate_requested';
  expiresAt: string;
}

export type SerializedRegenerateRecoveryCodesRequestResult =
  | RegenerateRecoveryCodesRequestedResult
  | { ok: false; name: string; message: string };

export interface RegenerateRecoveryCodesConfirmedResult {
  ok: true;
  kind: 'regenerate_confirmed' | 'regenerate_already_confirmed';
  recoveryCodes?: string[]; // populated on the just-redeemed branch only
}

export type SerializedRegenerateRecoveryCodesConfirmResult =
  | RegenerateRecoveryCodesConfirmedResult
  | { ok: false; name: string; message: string };
