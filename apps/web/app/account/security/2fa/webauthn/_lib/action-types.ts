/**
 * apps/web/app/account/security/2fa/webauthn/_lib/action-types.ts
 *
 * S102 — Typed errors + result shapes for the user-facing WebAuthn 2FA
 * surface. Clones the S98 TOTP _lib/action-types.ts shape verbatim with
 * WebAuthn-specific error names.
 *
 * Shared across the WebAuthn Server Action surfaces:
 *   - generateWebauthnRegistrationOptionsAction (mint challenge + opts JSON)
 *   - verifyWebauthnRegistrationAction          (verify + INSERT credential)
 *   - generateWebauthnAuthenticationOptionsAction (sign-in: mint challenge)
 *   - verifyWebauthnAtSignInAction              (sign-in: verify + counter bump)
 *   - requestDisableWebauthnCredentialAction    (email-confirm flow)
 *   - confirmDisableWebauthnCredentialAction    (token redeem + soft-delete)
 */

// ---------------------------------------------------------------------------
// Errors — shared
// ---------------------------------------------------------------------------

export class WebauthnTurnstileMissingTokenError extends Error {
  constructor() {
    super('Bot-protection token was missing. Please refresh the page and try again.');
    this.name = 'WebauthnTurnstileMissingTokenError';
  }
}

export class WebauthnTurnstileVerificationFailedError extends Error {
  constructor(public readonly errorCodes?: readonly string[]) {
    super('Bot-protection check failed. Please refresh the page and try again.');
    this.name = 'WebauthnTurnstileVerificationFailedError';
  }
}

export class WebauthnRateLimitedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `Too many WebAuthn attempts. Please wait about ${Math.max(
        1,
        Math.round(retryAfterSeconds / 60)
      )} minute(s) before trying again.`
    );
    this.name = 'WebauthnRateLimitedError';
  }
}

export class WebauthnNotSignedInError extends Error {
  constructor() {
    super('Sign in is required to enroll or use a security key.');
    this.name = 'WebauthnNotSignedInError';
  }
}

// ---------------------------------------------------------------------------
// Errors — enrollment
// ---------------------------------------------------------------------------

export class WebauthnEnrollChallengeMissingError extends Error {
  constructor() {
    super('Could not start security-key enrollment. Please refresh and try again.');
    this.name = 'WebauthnEnrollChallengeMissingError';
  }
}

export class WebauthnEnrollInvalidPayloadError extends Error {
  constructor(reason: string) {
    super(`Enrollment payload was malformed: ${reason}`);
    this.name = 'WebauthnEnrollInvalidPayloadError';
  }
}

export class WebauthnEnrollVerifyFailedError extends Error {
  constructor(public readonly reason: string) {
    super(
      "We couldn't verify the response from your security key. " +
        'Please remove it and try enrolling again.'
    );
    this.name = 'WebauthnEnrollVerifyFailedError';
  }
}

export class WebauthnEnrollPersistFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not save your security key. Please try again in a moment.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'WebauthnEnrollPersistFailedError';
  }
}

export class WebauthnMaxCredentialsReachedError extends Error {
  constructor(public readonly maxAllowed: number) {
    super(
      `You have reached the maximum of ${maxAllowed} active security keys. ` +
        'Remove one before enrolling another.'
    );
    this.name = 'WebauthnMaxCredentialsReachedError';
  }
}

// ---------------------------------------------------------------------------
// Errors — sign-in
// ---------------------------------------------------------------------------

export class WebauthnSignInNotEnrolledError extends Error {
  constructor() {
    super("You don't have a security key enrolled on this account.");
    this.name = 'WebauthnSignInNotEnrolledError';
  }
}

export class WebauthnSignInVerifyFailedError extends Error {
  constructor(public readonly reason: string) {
    super(
      "We couldn't verify your security key signature. " +
        'Please try again, or use an authenticator code / recovery code instead.'
    );
    this.name = 'WebauthnSignInVerifyFailedError';
  }
}

export class WebauthnCredentialNotFoundError extends Error {
  constructor() {
    super("This security key isn't recognized on your account.");
    this.name = 'WebauthnCredentialNotFoundError';
  }
}

export class WebauthnCredentialDisabledError extends Error {
  constructor() {
    super('This security key has been removed from your account.');
    this.name = 'WebauthnCredentialDisabledError';
  }
}

/**
 * LOAD-BEARING SECURITY ERROR — fires when the authenticator's reported
 * signature counter is <= the stored counter. Per the WebAuthn spec this
 * indicates a cloned authenticator. The action layer captures a Sentry
 * FATAL + audit row + rejects the sign-in.
 */
export class WebauthnCounterRollbackDetectedError extends Error {
  constructor() {
    super(
      'A security inconsistency was detected with this security key. ' +
        'For your safety, sign-in via this key is suspended. ' +
        'Please contact support@example.com immediately.'
    );
    this.name = 'WebauthnCounterRollbackDetectedError';
  }
}

// ---------------------------------------------------------------------------
// Errors — disable
// ---------------------------------------------------------------------------

export class WebauthnDisableEmailSendFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not send the disable-security-key confirmation email. Please try again in a moment.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'WebauthnDisableEmailSendFailedError';
  }
}

export class WebauthnDisableConfirmTokenNotFoundError extends Error {
  constructor() {
    super('This confirmation link is invalid or has been removed.');
    this.name = 'WebauthnDisableConfirmTokenNotFoundError';
  }
}

export class WebauthnDisableConfirmTokenExpiredError extends Error {
  constructor(public readonly expiresAt: Date) {
    super(`This confirmation link expired on ${expiresAt.toISOString()}.`);
    this.name = 'WebauthnDisableConfirmTokenExpiredError';
  }
}

export class WebauthnDisableSubjectMismatchError extends Error {
  constructor() {
    super(
      'This confirmation link is for a different security key than the one ' +
        'currently signed-in. Sign in as the link recipient + try again.'
    );
    this.name = 'WebauthnDisableSubjectMismatchError';
  }
}

// ---------------------------------------------------------------------------
// Result shapes
// ---------------------------------------------------------------------------

export interface GenerateWebauthnRegistrationOptionsOkResult {
  ok: true;
  kind: 'enrollment_options_minted';
  /** JSON to feed into the browser's startRegistration(). */
  optionsJSON: unknown;
}

export type SerializedGenerateWebauthnRegistrationOptionsResult =
  | GenerateWebauthnRegistrationOptionsOkResult
  | { ok: false; name: string; message: string };

export interface VerifyWebauthnRegistrationOkResult {
  ok: true;
  kind: 'enrollment_verified';
  credentialId: string;
  deviceName: string;
}

export type SerializedVerifyWebauthnRegistrationResult =
  | VerifyWebauthnRegistrationOkResult
  | { ok: false; name: string; message: string };

export interface GenerateWebauthnAuthenticationOptionsOkResult {
  ok: true;
  kind: 'authentication_options_minted';
  optionsJSON: unknown;
}

export type SerializedGenerateWebauthnAuthenticationOptionsResult =
  | GenerateWebauthnAuthenticationOptionsOkResult
  | { ok: false; name: string; message: string };

export interface VerifyWebauthnAtSignInOkResult {
  ok: true;
  kind: 'webauthn_verified';
  credentialId: string;
}

export type SerializedVerifyWebauthnAtSignInResult =
  | VerifyWebauthnAtSignInOkResult
  | { ok: false; name: string; message: string };

export interface ConfirmDisableWebauthnCredentialOkResult {
  ok: true;
  kind: 'webauthn_credential_disabled' | 'webauthn_full_disable_confirmed';
  remainingCount: number;
}

export type SerializedConfirmDisableWebauthnCredentialResult =
  | ConfirmDisableWebauthnCredentialOkResult
  | { ok: false; name: string; message: string };

/**
 * S103 retrofit — result of the NEW requestDisableWebauthnCredentialAction
 * email-confirm request phase (clones S98 disable-2FA shape).
 */
export interface RequestDisableWebauthnCredentialOkResult {
  ok: true;
  kind: 'request_sent';
  expiresAt: string;
  /** Either 'webauthn_disable_credential' (per-credential) or 'webauthn_disable_full'
   * (last credential AND no TOTP enrolled → full-disable cascade on confirm). */
  tokenKind: 'webauthn_disable_credential' | 'webauthn_disable_full';
}

export type SerializedRequestDisableWebauthnCredentialResult =
  | RequestDisableWebauthnCredentialOkResult
  | { ok: false; name: string; message: string };

/**
 * S103 retrofit — result of confirmDisableWebauthnCredentialAction
 * email-confirm redeem phase. Discriminates between the per-credential
 * untrust (other credentials remain) and the full-disable branch (last
 * credential removed, no TOTP enrolled → session_version_bumped_at bump).
 */
export interface ConfirmDisableWebauthnCredentialViaEmailOkResult {
  ok: true;
  kind:
    | 'webauthn_credential_disabled'
    | 'webauthn_full_disable_confirmed'
    | 'webauthn_disable_already_confirmed';
  remainingCount?: number;
}

export type SerializedConfirmDisableWebauthnCredentialViaEmailResult =
  | ConfirmDisableWebauthnCredentialViaEmailOkResult
  | { ok: false; name: string; message: string };
