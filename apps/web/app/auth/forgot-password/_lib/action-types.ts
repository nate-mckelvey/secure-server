/**
 * apps/web/app/auth/forgot-password/_lib/action-types.ts
 *
 * S256 Path PE-3 — serialized result types + typed errors for the
 * forgot-password request Server Action (the S97 action-types shape).
 *
 * ENUMERATION-SAFETY CONTRACT: the request action returns the SAME
 * constant success result for every well-formed submission — account
 * exists, account missing, deleted user, rate-limited, email-send
 * failure. The ONLY user-visible failure is the dormancy refusal (flag
 * off — unreachable through the UI because the page 404s first).
 */

/** The ONE response every well-formed submission receives. */
export interface RequestPasswordResetSubmitted {
  ok: true;
  kind: 'submitted';
}

export interface RequestPasswordResetFailure {
  ok: false;
  name: string;
  message: string;
}

export type SerializedRequestPasswordResetResult =
  | RequestPasswordResetSubmitted
  | RequestPasswordResetFailure;

/** Thrown when CREDENTIALS_LOGIN_ENABLED is off — the dormancy refusal. */
export class PasswordResetUnavailableError extends Error {
  constructor() {
    super('Password reset is not available.');
    this.name = 'PasswordResetUnavailableError';
  }
}

export const PASSWORD_RESET_CONSTANT_RESPONSE: RequestPasswordResetSubmitted = {
  ok: true,
  kind: 'submitted',
};
