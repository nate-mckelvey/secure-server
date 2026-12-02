/**
 * apps/web/app/account/security/2fa/trusted-devices/_lib/action-types.ts
 *
 * S103 — typed errors + result shapes for the user-facing trusted-device
 * surface. Closes carry-92 PERMANENTLY (in tandem with the schema + sign-in
 * mint + middleware bypass).
 *
 * Shared across four Server Action surfaces:
 *   - `requestDisableTrustedDeviceAction`     (per-device email-confirm)
 *   - `confirmDisableTrustedDeviceAction`     (per-device redeem + soft-delete)
 *   - `requestDisableAllTrustedDevicesAction` (panic: untrust-all email-confirm)
 *   - `confirmDisableAllTrustedDevicesAction` (untrust-all redeem + hard-delete
 *                                              + bump session_version + clear cookie)
 */

export class TrustedDeviceNotFoundError extends Error {
  constructor() {
    super("That trusted device doesn't exist or has already been removed.");
    this.name = 'TrustedDeviceNotFoundError';
  }
}

export class TrustedDeviceTurnstileMissingError extends Error {
  constructor() {
    super('Bot-protection token was missing. Please refresh the page and try again.');
    this.name = 'TrustedDeviceTurnstileMissingError';
  }
}

export class TrustedDeviceTurnstileFailedError extends Error {
  constructor(public readonly errorCodes?: readonly string[]) {
    super('Bot-protection check failed. Please refresh the page and try again.');
    this.name = 'TrustedDeviceTurnstileFailedError';
  }
}

export class TrustedDeviceRateLimitedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `Too many trusted-device requests. Please wait about ${Math.max(
        1,
        Math.round(retryAfterSeconds / 60)
      )} minute(s) before trying again.`
    );
    this.name = 'TrustedDeviceRateLimitedError';
  }
}

export class TrustedDeviceEmailSendFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not send the trusted-device confirmation email. Please try again in a moment.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'TrustedDeviceEmailSendFailedError';
  }
}

export class TrustedDeviceMissingConfirmTokenError extends Error {
  constructor() {
    super('Confirmation token is required.');
    this.name = 'TrustedDeviceMissingConfirmTokenError';
  }
}

export class TrustedDeviceConfirmTokenNotFoundError extends Error {
  constructor() {
    super('This confirmation link is invalid or has been removed.');
    this.name = 'TrustedDeviceConfirmTokenNotFoundError';
  }
}

export class TrustedDeviceConfirmTokenExpiredError extends Error {
  constructor(public readonly expiresAt: Date) {
    super(`This confirmation link expired on ${expiresAt.toISOString()}.`);
    this.name = 'TrustedDeviceConfirmTokenExpiredError';
  }
}

export class TrustedDevicePersistFailedError extends Error {
  constructor(cause?: string) {
    super(
      'Could not save the trusted-device change. Please try again in a moment.' +
        (cause ? ` (${cause})` : '')
    );
    this.name = 'TrustedDevicePersistFailedError';
  }
}

// ---------------------------------------------------------------------------
// Result shapes
// ---------------------------------------------------------------------------

export interface RequestDisableTrustedDeviceOkResult {
  ok: true;
  kind: 'request_sent';
  expiresAt: string;
}

export type SerializedRequestDisableTrustedDeviceResult =
  | RequestDisableTrustedDeviceOkResult
  | { ok: false; name: string; message: string };

export interface ConfirmDisableTrustedDeviceOkResult {
  ok: true;
  kind: 'untrust_confirmed' | 'untrust_already_confirmed';
  /** The number of remaining active trusted devices on the per-device flow. */
  remainingCount?: number;
  /** The total number of devices removed on the untrust-all flow. */
  removedCount?: number;
}

export type SerializedConfirmDisableTrustedDeviceResult =
  | ConfirmDisableTrustedDeviceOkResult
  | { ok: false; name: string; message: string };
