/**
 * apps/web/app/auth/reset-password/_lib/action-types.ts
 *
 * S256 Path PE-3 — serialized result types + typed errors for the
 * reset-password confirm Server Action.
 *
 * UNIFORM-FAILURE CONTRACT: invalid, expired, already-redeemed, and
 * wrong-kind tokens ALL surface as ResetPasswordInvalidLinkError with
 * the ONE message below — a probing caller cannot distinguish token
 * states. Validation errors (password shape) and the rate-limit error
 * are distinct because they describe the SUBMISSION, not the token —
 * no information about stored state leaks through them.
 */

export type SerializedResetPasswordResult =
  | { ok: true; kind: 'password_updated' }
  | { ok: false; name: string; message: string };

/** The ONE copy for every token-state failure. */
export const RESET_PASSWORD_INVALID_LINK_MESSAGE =
  'This password-reset link is invalid or has expired. Request a new one from the Forgot password page.';

/** Thrown when CREDENTIALS_LOGIN_ENABLED is off — the dormancy refusal. */
export class ResetPasswordUnavailableError extends Error {
  constructor() {
    super('Password reset is not available.');
    this.name = 'ResetPasswordUnavailableError';
  }
}

/** Uniform token-state failure (invalid / expired / redeemed / wrong kind). */
export class ResetPasswordInvalidLinkError extends Error {
  constructor() {
    super(RESET_PASSWORD_INVALID_LINK_MESSAGE);
    this.name = 'ResetPasswordInvalidLinkError';
  }
}

/** Submitted-password shape failure (min/max length, mismatch). */
export class ResetPasswordValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResetPasswordValidationError';
  }
}

/** Per-IP rate-limit failure on the confirm surface. */
export class ResetPasswordRateLimitedError extends Error {
  constructor(retryAfterSeconds: number) {
    super(
      `Too many attempts from your network. Try again in about ${Math.max(1, Math.ceil(retryAfterSeconds / 60))} minute(s).`
    );
    this.name = 'ResetPasswordRateLimitedError';
  }
}

/** Post-redeem persistence failure — the token is consumed; re-request. */
export class ResetPasswordPersistFailedError extends Error {
  constructor() {
    super(
      'We could not finish updating your password. Request a fresh link from the Forgot password page and try again.'
    );
    this.name = 'ResetPasswordPersistFailedError';
  }
}
