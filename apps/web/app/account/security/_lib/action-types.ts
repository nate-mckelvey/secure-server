/**
 * apps/web/app/account/security/_lib/action-types.ts
 *
 * S97 — typed errors + result shapes for the user-facing self-service
 * force-reauthentication surface. Lives in a non-`'use server'` file
 * because Next.js refuses to compile `'use server'` files that export
 * anything other than async functions.
 *
 * Two surfaces share this file:
 *   - `requestSelfServiceForceReauthAction` (apps/web/app/account/security/actions.ts)
 *   - `confirmSelfServiceForceReauthAction` (apps/web/app/account/security/confirm/actions.ts)
 *
 * Distinct from admin _lib/action-types.ts shapes — the /account/security
 * surface is user-self-service (the actor IS the subject); there's no
 * founder-protection / self-protection asymmetry.
 */

// ---------------------------------------------------------------------------
// Errors — request phase
// ---------------------------------------------------------------------------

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

export class ForceReauthRateLimitedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `You've reached the limit of self-service security requests for today. ` +
        `Try again in about ${Math.max(1, Math.round(retryAfterSeconds / 3600))} hour(s), ` +
        `or contact support@example.com if you need to act sooner.`
    );
    this.name = 'ForceReauthRateLimitedError';
  }
}

export class ForceReauthRequestPersistFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not record the security-action request. Please try again in a moment.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'ForceReauthRequestPersistFailedError';
  }
}

export class ForceReauthEmailSendFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not send the confirmation email. Please try again in a moment.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'ForceReauthEmailSendFailedError';
  }
}

export class InvalidAccountSecurityRequestSourceError extends Error {
  constructor(received: unknown) {
    super(
      `Unrecognized request source: ${typeof received === 'string' ? received : '<non-string>'}.`
    );
    this.name = 'InvalidAccountSecurityRequestSourceError';
  }
}

// ---------------------------------------------------------------------------
// Errors — confirm phase
// ---------------------------------------------------------------------------

export class MissingForceReauthTokenError extends Error {
  constructor() {
    super('Confirmation token is required.');
    this.name = 'MissingForceReauthTokenError';
  }
}

export class ForceReauthTokenNotFoundError extends Error {
  constructor() {
    super('This confirmation link is invalid or has been removed.');
    this.name = 'ForceReauthTokenNotFoundError';
  }
}

export class ForceReauthTokenExpiredError extends Error {
  constructor(public readonly expiresAt: Date) {
    super(`This confirmation link expired on ${expiresAt.toISOString()}.`);
    this.name = 'ForceReauthTokenExpiredError';
  }
}

export class ForceReauthSessionBumpFailedError extends Error {
  constructor(
    public readonly userId: number,
    cause?: string
  ) {
    super(`Could not invalidate other sessions for user ${userId}.` + (cause ? ` (${cause})` : ''));
    this.name = 'ForceReauthSessionBumpFailedError';
  }
}

/**
 * S99 — Per-IP rate-limit guard on /account/security/confirm POST. Closes
 * carry-87. Defense vs distributed attackers grabbing many confirm tokens
 * from many users. Fail-open on Redis-dormant per S97 codification.
 */
export class ForceReauthConfirmPerIpRateLimitedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `Too many confirmation attempts from this network. Please wait about ${Math.max(
        1,
        Math.round(retryAfterSeconds / 60)
      )} minute(s) before trying again.`
    );
    this.name = 'ForceReauthConfirmPerIpRateLimitedError';
  }
}

// ---------------------------------------------------------------------------
// Result shapes — request phase
// ---------------------------------------------------------------------------

export interface RequestForceReauthOkResult {
  ok: true;
  kind: 'requested';
  /** Subject userId; rendered as a debug fingerprint only. */
  userId: number;
  /** ISO timestamp of the request. */
  requestedAt: string;
  /** ISO timestamp of when the email link expires. */
  expiresAt: string;
}

export type SerializedRequestForceReauthResult =
  | RequestForceReauthOkResult
  | { ok: false; name: string; message: string };

// ---------------------------------------------------------------------------
// Result shapes — confirm phase
// ---------------------------------------------------------------------------

export interface ConfirmJustRedeemedResult {
  ok: true;
  kind: 'just_redeemed';
  /** Subject userId (the user whose sessions are now revoked). */
  userId: number;
  /** ISO timestamp of the redeem. */
  redeemedAt: string;
}

export interface ConfirmAlreadyRedeemedResult {
  ok: true;
  kind: 'already_redeemed';
  userId: number;
  previousRedeemedAt: string;
}

export type SerializedConfirmForceReauthResult =
  | ConfirmJustRedeemedResult
  | ConfirmAlreadyRedeemedResult
  | { ok: false; name: string; message: string };
