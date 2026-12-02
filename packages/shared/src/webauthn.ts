/**
 * packages/shared/src/webauthn.ts
 *
 * S102 — WebAuthn primitives for the user-facing hardware-key 2FA surface.
 * Closes carry-91 PERMANENTLY (in tandem with the schema-adjacent helper +
 * Server Actions + sign-in flow extension).
 *
 * SECOND member of the S98 2FA enrollment class (rule-of-three precursor
 * at N=2). Shape clones the S98 TOTP enrollment shape:
 *   Turnstile + per-userId rate-limit + email-confirm + audit_log + Server
 *   Actions on the web side. Primitives wrapping @simplewebauthn/server
 *   live HERE so non-Next runtimes (worker, scheduler — if a future cron
 *   touches webauthn rows) can import them too. NO 'server-only' (S63
 *   codification).
 *
 * Storage shape (S102 codification — locked in by parity tests in the
 * Wave-2 helper test file):
 *   credential.id          → VARCHAR(255), base64url string (column UNIQUE)
 *   credential.publicKey   → BLOB, raw CBOR-encoded bytes. NEVER base64-
 *                            encode before storage; the lib expects raw
 *                            Uint8Array on the verify path; round-trip
 *                            base64 introduces error-prone surface area.
 *   credential.counter     → BIGINT UNSIGNED (strictly monotonic; rollback
 *                            indicates a cloned authenticator + must reject).
 *   credential.transports  → JSON array of transport strings.
 *
 * RP_ID / origin / config (Q1 sign-off):
 *   Default RP_ID = 'portal.example.com'; default origin = 'https://${RP_ID}'.
 *   Dev override via env: WEBAUTHN_RP_ID + WEBAUTHN_ORIGIN. Resolved at
 *   call-time (NOT at module-init) so tests can flip env vars between
 *   cases without restarting the module.
 *
 * Rate-limit (THIRD consumer of S99 per-key — rule-of-three CONFIRMED at
 * S102 and codified as canonical primitive for any new user-facing
 * security-action surface):
 *   - WEBAUTHN_ENROLL_VERIFY_MAX_PER_HOUR = 5  (mirrors TOTP enroll-verify)
 *   - WEBAUTHN_SIGNIN_VERIFY_MAX_PER_HOUR = 10 (slightly higher because
 *     hardware-key sign-in has natural retries on touch failures)
 *
 * Multi-credential support:
 *   MAX_ACTIVE_WEBAUTHN_CREDENTIALS_PER_USER = 5 (Q3 sign-off — supports
 *   YubiKey + iCloud Keychain + 3 backups). Enforce at the action layer
 *   by counting active credentials BEFORE generating registration options.
 *
 * Recovery codes (Q4 sign-off):
 *   SHARED across TOTP + WebAuthn (method-agnostic). The user_2fa_recovery_
 *   codes table from S98 stays unchanged + redeemRecoveryCodeByHash works
 *   from either method's sign-in branch.
 *
 * Counter ratchet (load-bearing security per S102 codification):
 *   WebAuthn requires that the credential's signature counter strictly
 *   increase on each use. The verify path here returns newCounter; the
 *   action layer calls bumpWebauthnCredentialCounter which uses an atomic
 *   UPDATE WHERE counter < newCounter. If 0 rows affected, the helper
 *   returns the rollback outcome + the action throws
 *   WebauthnCounterRollbackError + Sentry FATAL + audit row + sign-in
 *   rejected. Per the W3C spec this indicates a cloned authenticator.
 */

import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  type WebAuthnCredential,
} from '@simplewebauthn/server';

// ---------------------------------------------------------------------------
// Config — resolved at call time so tests / dev can flip env
// ---------------------------------------------------------------------------

const DEFAULT_RP_ID = 'portal.example.com';

export const WEBAUTHN_RP_NAME = 'Client Portal';

export function getWebauthnRpId(): string {
  const v = process.env.WEBAUTHN_RP_ID;
  return v && v.trim().length > 0 ? v.trim() : DEFAULT_RP_ID;
}

export function getWebauthnOrigin(): string {
  const v = process.env.WEBAUTHN_ORIGIN;
  if (v && v.trim().length > 0) return v.trim();
  return `https://${getWebauthnRpId()}`;
}

// ---------------------------------------------------------------------------
// Rate-limit budgets + caps + audit-action namespace + request-source enum
// ---------------------------------------------------------------------------

export const WEBAUTHN_ENROLL_VERIFY_MAX_PER_HOUR = 5;
export const WEBAUTHN_SIGNIN_VERIFY_MAX_PER_HOUR = 10;
export const WEBAUTHN_VERIFY_RATE_WINDOW_SECONDS = 60 * 60;

export const MAX_ACTIVE_WEBAUTHN_CREDENTIALS_PER_USER = 5;

export const WEBAUTHN_AUDIT_ACTIONS = {
  enrolled: 'user.two_factor_webauthn.enrolled',
  enroll_failed: 'user.two_factor_webauthn.enroll_failed',
  verified: 'user.two_factor_webauthn.verified',
  verify_failed: 'user.two_factor_webauthn.verify_failed',
  counter_rollback_detected: 'user.two_factor_webauthn.counter_rollback_detected',
  disabled: 'user.two_factor_webauthn.disabled',
  disable_requested: 'user.two_factor_webauthn.disable_requested',
} as const;

/** Request-source enum for the webauthn email-confirm flows. Cross-enum
 * REJECT guard in Wave 4 test file asserts disjointness with S88+S89+S93+
 * S94+S97+S98+S100 enums (7th regulated regime). Documents OVERLAP with
 * S97 + S98 ('self_service' is shared across user-facing security
 * surfaces). */
export const WEBAUTHN_REQUEST_SOURCES = ['self_service'] as const;
export type WebauthnRequestSource = (typeof WEBAUTHN_REQUEST_SOURCES)[number];

// ---------------------------------------------------------------------------
// Typed errors
// ---------------------------------------------------------------------------

export class WebauthnVerificationError extends Error {
  override readonly name = 'WebauthnVerificationError';
  constructor(message: string) {
    super(message);
  }
}

export class WebauthnCounterRollbackError extends Error {
  override readonly name = 'WebauthnCounterRollbackError';
  constructor(
    public readonly storedCounter: number,
    public readonly submittedCounter: number
  ) {
    super(
      `WebAuthn signature counter rollback detected: stored=${storedCounter}, submitted=${submittedCounter}. ` +
        `Possible cloned authenticator.`
    );
  }
}

export class WebauthnMaxCredentialsError extends Error {
  override readonly name = 'WebauthnMaxCredentialsError';
  constructor(public readonly maxAllowed: number) {
    super(
      `Max active WebAuthn credentials reached (${maxAllowed}). ` +
        `Remove an existing credential before enrolling another.`
    );
  }
}

// ---------------------------------------------------------------------------
// Registration — generate + verify
// ---------------------------------------------------------------------------

export interface GenerateRegistrationOptsInput {
  /** Stable, unique user id (DB primary key; stringified into userID bytes). */
  userId: number;
  /** Human-readable username (typically email). */
  userName: string;
  /** Optional display name. Defaults to userName. */
  userDisplayName?: string;
  /** Existing active credentials, used to populate excludeCredentials. */
  existingCredentials: ReadonlyArray<{
    credentialId: string;
    transports?: AuthenticatorTransportFuture[];
  }>;
  /** User verification policy (Q5 sign-off default = 'preferred'). */
  userVerification?: 'required' | 'preferred' | 'discouraged';
}

export async function generateRegistrationOptionsForUser(
  input: GenerateRegistrationOptsInput
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  if (input.existingCredentials.length >= MAX_ACTIVE_WEBAUTHN_CREDENTIALS_PER_USER) {
    throw new WebauthnMaxCredentialsError(MAX_ACTIVE_WEBAUTHN_CREDENTIALS_PER_USER);
  }
  const userIdBytes = new TextEncoder().encode(String(input.userId));
  return generateRegistrationOptions({
    rpName: WEBAUTHN_RP_NAME,
    rpID: getWebauthnRpId(),
    userName: input.userName,
    userID: userIdBytes,
    userDisplayName: input.userDisplayName ?? input.userName,
    excludeCredentials: input.existingCredentials.map((c) => ({
      id: c.credentialId,
      transports: c.transports,
    })),
    authenticatorSelection: {
      residentKey: 'preferred',
      userVerification: input.userVerification ?? 'preferred',
    },
    supportedAlgorithmIDs: [-7, -257], // ES256 + RS256
  });
}

export interface VerifyRegistrationInput {
  expectedChallenge: string;
  response: RegistrationResponseJSON;
  expectedOrigin?: string | string[];
  expectedRPID?: string | string[];
  /** Defaults to false (matches authenticatorSelection.userVerification='preferred'). */
  requireUserVerification?: boolean;
}

export interface VerifyRegistrationOk {
  ok: true;
  /** base64url-encoded credential id. */
  credentialId: string;
  /** Raw CBOR-encoded public key bytes — store verbatim into the BLOB column. */
  publicKey: Uint8Array;
  /** Signature counter at registration time (typically 0). */
  counter: number;
  transports: AuthenticatorTransportFuture[] | undefined;
  aaguid: string;
}

export interface VerifyRegistrationFailure {
  ok: false;
  reason: string;
}

export type VerifyRegistrationResult = VerifyRegistrationOk | VerifyRegistrationFailure;

export async function verifyRegistrationResponseFromUser(
  input: VerifyRegistrationInput
): Promise<VerifyRegistrationResult> {
  let result;
  try {
    result = await verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: input.expectedChallenge,
      expectedOrigin: input.expectedOrigin ?? getWebauthnOrigin(),
      expectedRPID: input.expectedRPID ?? getWebauthnRpId(),
      requireUserVerification: input.requireUserVerification ?? false,
    });
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'verify_threw' };
  }

  if (!result.verified || !result.registrationInfo) {
    return { ok: false, reason: 'not_verified' };
  }
  const ri = result.registrationInfo;
  return {
    ok: true,
    credentialId: ri.credential.id,
    publicKey: ri.credential.publicKey,
    counter: ri.credential.counter,
    transports: ri.credential.transports,
    aaguid: ri.aaguid,
  };
}

// ---------------------------------------------------------------------------
// Authentication — generate + verify
// ---------------------------------------------------------------------------

export interface GenerateAuthenticationOptsInput {
  /** Empty array → user is challenged for ANY enrolled credential. */
  allowedCredentials: ReadonlyArray<{
    credentialId: string;
    transports?: AuthenticatorTransportFuture[];
  }>;
  userVerification?: 'required' | 'preferred' | 'discouraged';
}

export async function generateAuthenticationOptionsForUser(
  input: GenerateAuthenticationOptsInput
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return generateAuthenticationOptions({
    rpID: getWebauthnRpId(),
    allowCredentials: input.allowedCredentials.map((c) => ({
      id: c.credentialId,
      transports: c.transports,
    })),
    userVerification: input.userVerification ?? 'preferred',
  });
}

export interface VerifyAuthenticationInput {
  expectedChallenge: string;
  response: AuthenticationResponseJSON;
  /** Stored credential row data. publicKey is the raw BLOB bytes. */
  credential: {
    credentialId: string;
    publicKey: Uint8Array;
    counter: number;
    transports?: AuthenticatorTransportFuture[];
  };
  expectedOrigin?: string | string[];
  expectedRPID?: string | string[];
  requireUserVerification?: boolean;
}

export interface VerifyAuthenticationOk {
  ok: true;
  /** Counter reported by the authenticator. Caller MUST ratchet via the
   * helper's atomic UPDATE WHERE counter < newCounter — reject on rollback. */
  newCounter: number;
  userVerified: boolean;
}

export interface VerifyAuthenticationFailure {
  ok: false;
  reason: string;
}

export type VerifyAuthenticationResult = VerifyAuthenticationOk | VerifyAuthenticationFailure;

export async function verifyAuthenticationResponseFromUser(
  input: VerifyAuthenticationInput
): Promise<VerifyAuthenticationResult> {
  let result;
  try {
    // .slice() forces the Uint8Array's underlying buffer to be a concrete
    // ArrayBuffer (not SharedArrayBuffer), satisfying the lib's
    // Uint8Array_ = Uint8Array<ArrayBuffer> type alias under TS 5.7+
    // strict generics.
    const credential: WebAuthnCredential = {
      id: input.credential.credentialId,
      publicKey: input.credential.publicKey.slice(),
      counter: input.credential.counter,
      transports: input.credential.transports,
    };
    result = await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: input.expectedChallenge,
      expectedOrigin: input.expectedOrigin ?? getWebauthnOrigin(),
      expectedRPID: input.expectedRPID ?? getWebauthnRpId(),
      credential,
      requireUserVerification: input.requireUserVerification ?? false,
    });
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'verify_threw' };
  }

  if (!result.verified) {
    return { ok: false, reason: 'not_verified' };
  }
  return {
    ok: true,
    newCounter: result.authenticationInfo.newCounter,
    userVerified: result.authenticationInfo.userVerified,
  };
}
