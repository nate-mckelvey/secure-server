/**
 * apps/web/app/account/security/2fa/email-otp/_lib/action-types.ts
 *
 * Path-AP-email-OTP-2fa-enrollment-class-N5-closure / S112 — typed errors +
 * result shapes for the user-facing email-OTP 2FA surface. FIFTH member of
 * the S98 2FA enrollment class. Closes rule-of-five.
 *
 * Lives in a non-`'use server'` file because Next.js refuses to compile
 * `'use server'` files that export anything other than async functions.
 *
 * Shared across four Server Action surfaces (plus the sign-in branch in
 * /auth/2fa/actions.ts which imports these types):
 *   - `enrollEmailOtpAction`                  (mint code + send email)
 *   - `verifyEmailOtpEnrollmentAction`        (consume code + persist enrollment)
 *   - `sendEmailOtpSignInCodeAction`          (sign-in: mint fresh code + send)
 *   - `verifyEmailOtpSignInAction`            (sign-in: consume code + clear 2FA flag)
 */

// ---------------------------------------------------------------------------
// Errors — shared
// ---------------------------------------------------------------------------

export class EmailOtpMisconfiguredError extends Error {
  constructor(public readonly reason: string) {
    super(
      "Email two-factor authentication isn't fully configured on this server. " +
        'Please contact support@example.com.'
    );
    this.name = 'EmailOtpMisconfiguredError';
  }
}

export class EmailOtpTurnstileMissingTokenError extends Error {
  constructor() {
    super('Bot-protection token was missing. Please refresh the page and try again.');
    this.name = 'EmailOtpTurnstileMissingTokenError';
  }
}

export class EmailOtpTurnstileVerificationFailedError extends Error {
  constructor(public readonly errorCodes?: readonly string[]) {
    super('Bot-protection check failed. Please refresh the page and try again.');
    this.name = 'EmailOtpTurnstileVerificationFailedError';
  }
}

export class EmailOtpRateLimitedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `Too many attempts. Please wait about ${Math.max(
        1,
        Math.round(retryAfterSeconds / 60)
      )} minute(s) before trying again.`
    );
    this.name = 'EmailOtpRateLimitedError';
  }
}

export class EmailOtpInvalidPayloadError extends Error {
  constructor(reason: string) {
    super(`Email-OTP payload is invalid: ${reason}`);
    this.name = 'EmailOtpInvalidPayloadError';
  }
}

export class EmailOtpInvalidCodeError extends Error {
  constructor() {
    super("That code didn't match. Check the email we just sent and try again.");
    this.name = 'EmailOtpInvalidCodeError';
  }
}

export class EmailOtpExpiredCodeError extends Error {
  constructor() {
    super('That code has expired. Request a fresh code and try again.');
    this.name = 'EmailOtpExpiredCodeError';
  }
}

export class EmailOtpAlreadyConsumedError extends Error {
  constructor() {
    super('That code was already used. Request a fresh code and try again.');
    this.name = 'EmailOtpAlreadyConsumedError';
  }
}

export class EmailOtpPersistFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not save your email-OTP request. Please try again in a moment.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'EmailOtpPersistFailedError';
  }
}

export class EmailOtpSendFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not send the email-OTP code. Please try again in a moment.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'EmailOtpSendFailedError';
  }
}

export class EmailOtpAlreadyEnrolledError extends Error {
  constructor() {
    super(
      'Two-factor authentication is already enabled on this account. ' +
        'Disable it first if you want to re-enroll.'
    );
    this.name = 'EmailOtpAlreadyEnrolledError';
  }
}

export class EmailOtpSignInNotEnrolledError extends Error {
  constructor() {
    super("Email-OTP two-factor authentication isn't enabled on this account.");
    this.name = 'EmailOtpSignInNotEnrolledError';
  }
}

// ---------------------------------------------------------------------------
// Errors — disable surface (S113)
// ---------------------------------------------------------------------------

export class EmailOtpDisableEmailSendFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not send the disable-email-OTP confirmation email. Please try again.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'EmailOtpDisableEmailSendFailedError';
  }
}

export class EmailOtpDisableNotEnrolledError extends Error {
  constructor() {
    super("Email-OTP two-factor authentication isn't enabled on this account.");
    this.name = 'EmailOtpDisableNotEnrolledError';
  }
}

export class EmailOtpDisableMissingConfirmTokenError extends Error {
  constructor() {
    super('The disable confirmation link is missing its token. Please open the email again.');
    this.name = 'EmailOtpDisableMissingConfirmTokenError';
  }
}

export class EmailOtpDisableConfirmTokenNotFoundError extends Error {
  constructor() {
    super('That disable link is not valid (or was already used). Request a new one.');
    this.name = 'EmailOtpDisableConfirmTokenNotFoundError';
  }
}

export class EmailOtpDisableConfirmTokenExpiredError extends Error {
  constructor(public readonly expiresAt: Date) {
    super('That disable link has expired. Request a new one.');
    this.name = 'EmailOtpDisableConfirmTokenExpiredError';
  }
}

export class EmailOtpDisablePerIpRateLimitedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `Too many disable attempts from this network. Please wait about ${Math.max(
        1,
        Math.round(retryAfterSeconds / 60)
      )} minute(s) before trying again.`
    );
    this.name = 'EmailOtpDisablePerIpRateLimitedError';
  }
}

export class EmailOtpDisableSecondFactorMissingError extends Error {
  constructor() {
    super(
      'A second factor is required to disable email-OTP. Enter a fresh email code or a recovery code.'
    );
    this.name = 'EmailOtpDisableSecondFactorMissingError';
  }
}

export class EmailOtpDisableSecondFactorVerifyFailedError extends Error {
  constructor() {
    super("That second-factor didn't match. Try again with a fresh code or a recovery code.");
    this.name = 'EmailOtpDisableSecondFactorVerifyFailedError';
  }
}

export class EmailOtpDisableRecoveryCodeNotFoundError extends Error {
  constructor() {
    super('That recovery code is not valid. Try again with a different code.');
    this.name = 'EmailOtpDisableRecoveryCodeNotFoundError';
  }
}

export class EmailOtpDisableRecoveryCodeAlreadyUsedError extends Error {
  constructor(public readonly previousUsedAt: Date) {
    super('That recovery code was already used. Try a different code.');
    this.name = 'EmailOtpDisableRecoveryCodeAlreadyUsedError';
  }
}

// ---------------------------------------------------------------------------
// Result shapes — enrollment
// ---------------------------------------------------------------------------

export interface EnrollEmailOtpCodeSentResult {
  ok: true;
  kind: 'email_otp_sent';
  sentToEmail: string;
  /** ISO timestamp; the client can render a countdown until this moment. */
  expiresAt: string;
}

export type SerializedEnrollEmailOtpResult =
  | EnrollEmailOtpCodeSentResult
  | { ok: false; name: string; message: string };

export interface VerifyEmailOtpEnrollmentOkResult {
  ok: true;
  kind: 'enrollment_verified';
  /** 10 plaintext recovery codes — display ONCE in the show-once modal. */
  recoveryCodes: string[];
}

export type SerializedVerifyEmailOtpEnrollmentResult =
  | VerifyEmailOtpEnrollmentOkResult
  | { ok: false; name: string; message: string };

// ---------------------------------------------------------------------------
// Result shapes — sign-in
// ---------------------------------------------------------------------------

export interface SendEmailOtpSignInCodeOkResult {
  ok: true;
  kind: 'signin_code_sent';
  sentToEmail: string;
  expiresAt: string;
}

export type SerializedSendEmailOtpSignInCodeResult =
  | SendEmailOtpSignInCodeOkResult
  | { ok: false; name: string; message: string };

export interface VerifyEmailOtpAtSignInOkResult {
  ok: true;
  kind: 'email_otp_verified';
}

export type SerializedVerifyEmailOtpAtSignInResult =
  | VerifyEmailOtpAtSignInOkResult
  | { ok: false; name: string; message: string };

// ---------------------------------------------------------------------------
// Result shapes — disable surface (S113)
// ---------------------------------------------------------------------------

export interface DisableEmailOtpRequestOkResult {
  ok: true;
  kind: 'disable_requested';
  expiresAt: string;
}

export type SerializedDisableEmailOtpRequestResult =
  | DisableEmailOtpRequestOkResult
  | { ok: false; name: string; message: string };

export type EmailOtpDisableMethod = 'email_otp' | 'recovery_code';

export type SerializedDisableEmailOtpConfirmResult =
  | { ok: true; kind: 'disable_confirmed'; disableMethod: EmailOtpDisableMethod }
  | { ok: true; kind: 'disable_already_confirmed' }
  | { ok: false; name: string; message: string };
