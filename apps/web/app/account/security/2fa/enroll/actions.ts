/**
 * apps/web/app/account/security/2fa/enroll/actions.ts
 *
 * P15-65f-user-facing-2fa / S98 — Enrollment Server Actions for the
 * TOTP-based 2FA surface at /account/security/2fa/enroll. Closes
 * carry-88 (in tandem with the sign-in verify + disable + regenerate
 * flows).
 *
 * Two actions:
 *   1. `enrollTwoFactorAction` — mints a fresh TOTP secret + returns
 *      the base32 form + otpauth:// URI for the QR code. No DB write
 *      yet (the secret is only persisted after the user proves they
 *      successfully scanned it by entering a valid code).
 *   2. `verifyTwoFactorEnrollmentAction` — accepts the same base32
 *      secret round-tripped from the client (the secret is already
 *      naked in the QR code's otpauth URI so re-sending it is no
 *      additional exposure) plus the user-supplied code. Verifies the
 *      code with ±1 step tolerance. On success: encrypts the secret +
 *      INSERTs the row + UPDATEs users.two_factor_enabled_at +
 *      generates 10 recovery codes + INSERTs the batch + writes audit
 *      row + returns the plaintext recovery codes for the
 *      show-once modal.
 *
 * Plaintext leak surface (S95 codification):
 *   - The TOTP base32 secret flows through enrollTwoFactorAction's
 *     return value, into the client form state, back into
 *     verifyTwoFactorEnrollmentAction's form data, and is then dropped
 *     after encryption. NEVER persisted in audit_log / Sentry / logger
 *     / Resend tags.
 *   - The recovery codes plaintext flows through
 *     verifyTwoFactorEnrollmentAction's return value into the
 *     plaintext-show-once modal, then dropped. NEVER persisted.
 *   - Dedicated tests assert plaintext NOT in audit_log payload
 *     JSON serialization.
 *
 * SAME-SESSION-PRESERVATION (S97 codification):
 *   Enrollment does NOT bump session_version_bumped_at. The user is
 *   currently signed in and enrolling 2FA for future sign-ins; their
 *   current cookie is unaffected. The middleware-gated 2FA flag IS
 *   stamped onto the JWT via the next OAuth callback (auth.ts
 *   events.signIn), but the current cookie's flag will only be true
 *   after the user signs out + back in. Since the user is already
 *   inside the gate, this is the correct UX. Disable-2FA + regenerate
 *   flows DO bump session_version_bumped_at via the email-confirm
 *   flow per the high-blast threat model.
 */

'use server';

import { headers } from 'next/headers';
import { randomUUID } from 'node:crypto';
import * as Sentry from '@sentry/nextjs';

import { auditLog } from '@/lib/audit-log';
import { requireSignedInUser } from '@/lib/auth-helpers';
import { checkTotpEnrollVerifyRateLimit } from '@/lib/rate-limit/totp-rate-limit';
import { getTotpEncryptionKeyOrThrow } from '@/lib/totp-encryption-key';
import {
  TOTP_ISSUER,
  TWO_FACTOR_AUDIT_ACTIONS,
  base32Decode,
  buildOtpauthUri,
  encrypt,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  logger,
  normalizeRecoveryCode,
  truncateClientIp,
  verifyTotpCode,
} from '@client/shared';
import {
  db,
  eq,
  insertRecoveryCodeBatch,
  insertUser2faSecret,
  disableActiveUser2faSecretByUserId,
  users,
} from '@client/db';

import {
  TurnstileMissingTokenError,
  TurnstileVerificationFailedError,
  TwoFactorAlreadyEnrolledError,
  TwoFactorEnrollmentInvalidPayloadError,
  TwoFactorEnrollmentPersistFailedError,
  TwoFactorEnrollmentVerifyFailedError,
  TwoFactorMisconfiguredError,
  TwoFactorRateLimitedError,
  type SerializedEnrollTwoFactorResult,
  type SerializedVerifyTwoFactorEnrollmentResult,
} from '../_lib/action-types';
import { makeActionErrorMapper } from '@/lib/action-errors';

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const ENROLL_TURNSTILE_ACTION = 'totp_enroll';
const VERIFY_TURNSTILE_ACTION = 'totp_enroll_verify';

// ---------------------------------------------------------------------------
// enrollTwoFactorAction — mint the secret + return the otpauth URI.
// ---------------------------------------------------------------------------

export async function enrollTwoFactorAction(
  _prev: SerializedEnrollTwoFactorResult | undefined,
  formData: FormData
): Promise<SerializedEnrollTwoFactorResult> {
  try {
    const user = await requireSignedInUser('/account/security/2fa/enroll');

    // Validate Turnstile to defend against scripted enumeration of
    // secret-mint requests.
    const turnstileToken = formData.get('cf-turnstile-response');
    if (typeof turnstileToken !== 'string' || turnstileToken.trim().length === 0) {
      throw new TurnstileMissingTokenError();
    }
    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const remoteIp = xff?.split(',')[0]?.trim();
    await verifyTurnstileOrThrow({
      token: turnstileToken,
      remoteIp,
      expectedAction: ENROLL_TURNSTILE_ACTION,
    });

    // Confirm the encryption key is configured BEFORE minting the secret;
    // otherwise the user would see the QR but the verify step would fail.
    // Throws TwoFactorMisconfiguredError on missing/malformed env.
    getTotpEncryptionKeyOrThrow();

    const { base32 } = generateTotpSecret();
    const otpauthUri = buildOtpauthUri({
      accountName: user.email,
      issuer: TOTP_ISSUER,
      base32Secret: base32,
    });

    return {
      ok: true,
      kind: 'enrolled_pending_verify',
      base32Secret: base32,
      otpauthUri,
      accountEmail: user.email,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor.enroll.mint' } });
    return toEnrollError(err);
  }
}

// ---------------------------------------------------------------------------
// verifyTwoFactorEnrollmentAction — verify code + persist enrollment.
// ---------------------------------------------------------------------------

export async function verifyTwoFactorEnrollmentAction(
  _prev: SerializedVerifyTwoFactorEnrollmentResult | undefined,
  formData: FormData
): Promise<SerializedVerifyTwoFactorEnrollmentResult> {
  try {
    const user = await requireSignedInUser('/account/security/2fa/enroll');

    const turnstileToken = formData.get('cf-turnstile-response');
    if (typeof turnstileToken !== 'string' || turnstileToken.trim().length === 0) {
      throw new TurnstileMissingTokenError();
    }
    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const remoteIp = xff?.split(',')[0]?.trim();
    await verifyTurnstileOrThrow({
      token: turnstileToken,
      remoteIp,
      expectedAction: VERIFY_TURNSTILE_ACTION,
    });

    // Rate-limit: distinct key from sign-in verify per Q5 sign-off.
    const rateOutcome = await checkTotpEnrollVerifyRateLimit({ userId: user.id });
    if (!rateOutcome.ok && rateOutcome.kind === 'limited') {
      throw new TwoFactorRateLimitedError(rateOutcome.retryAfterSeconds);
    }

    // Extract + validate the round-tripped base32 secret + code from the
    // form. We don't trust the shape — both fields must be strings of
    // the expected character classes.
    const base32Secret = formData.get('base32_secret');
    if (typeof base32Secret !== 'string' || !/^[A-Z2-7]{16,128}$/.test(base32Secret)) {
      throw new TwoFactorEnrollmentInvalidPayloadError('base32_secret missing or malformed');
    }
    const code = formData.get('code');
    if (typeof code !== 'string') {
      throw new TwoFactorEnrollmentInvalidPayloadError('code missing');
    }

    // Decode the base32 → raw bytes for verification + encryption.
    let secretBytes: Buffer;
    try {
      secretBytes = base32Decode(base32Secret);
    } catch (err) {
      throw new TwoFactorEnrollmentInvalidPayloadError(
        err instanceof Error ? err.message : 'base32 decode failed'
      );
    }

    // Verify the user-supplied code matches the secret at the current
    // time (±1 step tolerance per default).
    const verifyResult = verifyTotpCode({
      secret: secretBytes,
      code,
      unixSeconds: Math.floor(Date.now() / 1000),
    });
    if (!verifyResult.valid) {
      throw new TwoFactorEnrollmentVerifyFailedError();
    }

    // Encrypt + persist (load the key BEFORE we kick off persistence so
    // a misconfig fails fast rather than mid-write).
    const key = getTotpEncryptionKeyOrThrow();
    let encrypted: ReturnType<typeof encrypt>;
    try {
      encrypted = encrypt({ plaintext: base32Secret, key });
    } catch (err) {
      throw new TwoFactorMisconfiguredError(err instanceof Error ? err.message : 'encrypt failed');
    }

    // Disable any pre-existing active secret (idempotency for the rare
    // re-enrollment path). If the active-row check fails the user is
    // surfaced TwoFactorAlreadyEnrolledError instead, but in practice
    // a user with an active enrollment would not be on the enroll page
    // (the loader for /account/security checks two_factor_enabled_at +
    // hides the Set-up button).
    const disableOutcome = await disableActiveUser2faSecretByUserId({
      userId: user.id,
      disabledAt: new Date(),
    });
    if (!disableOutcome.ok) {
      throw new TwoFactorEnrollmentPersistFailedError(
        disableOutcome.error instanceof Error ? disableOutcome.error.message : undefined
      );
    }

    const enrolledAt = new Date();
    const insertSecretOutcome = await insertUser2faSecret({
      userId: user.id,
      encryptedSecret: encrypted.encryptedBlob,
      encryptionKeyId: encrypted.encryptionKeyId,
      enrolledAt,
    });
    if (!insertSecretOutcome.ok) {
      throw new TwoFactorEnrollmentPersistFailedError(
        insertSecretOutcome.error instanceof Error ? insertSecretOutcome.error.message : undefined
      );
    }

    // Flip the user's two_factor_enabled_at marker so the next OAuth
    // sign-in stamps the requires2faVerification flag on the JWT.
    try {
      await db
        .update(users)
        .set({ twoFactorEnabledAt: enrolledAt, updatedAt: enrolledAt })
        .where(eq(users.id, user.id));
    } catch (err) {
      throw new TwoFactorEnrollmentPersistFailedError(
        err instanceof Error ? err.message : 'flip enabled flag failed'
      );
    }

    // Generate 10 recovery codes plaintext, hash each, INSERT the batch.
    const recoveryCodes = generateRecoveryCodes();
    const batchId = randomUUID();
    const batchEntries = recoveryCodes.map((displayed) => {
      const normalized = normalizeRecoveryCode(displayed);
      if (!normalized) {
        // Should not happen — the generator produces conformant output —
        // but treat as invariant violation if it does.
        throw new TwoFactorEnrollmentPersistFailedError('generator produced non-normalizable code');
      }
      return { codeHash: hashRecoveryCode(normalized) };
    });

    const insertCodesOutcome = await insertRecoveryCodeBatch({
      userId: user.id,
      generationBatchId: batchId,
      issuedAt: enrolledAt,
      entries: batchEntries,
    });
    if (!insertCodesOutcome.ok) {
      throw new TwoFactorEnrollmentPersistFailedError(
        insertCodesOutcome.error instanceof Error ? insertCodesOutcome.error.message : undefined
      );
    }

    // Audit row — defense-in-depth payload INCLUDES userId + userEmail +
    // recoveryCodesCount + secretId + batchId + truncatedIp. EXCLUDES the
    // plaintext secret + plaintext recovery codes + recovery code hashes
    // (the hashes are derivable from the persisted column, no need to
    // duplicate). The dedicated plaintext-leak test asserts the payload
    // JSON does not contain the plaintext base32 secret or any recovery
    // code plaintext substring.
    const requestedIp = truncateClientIp(xff);
    await auditLog({
      actionType: TWO_FACTOR_AUDIT_ACTIONS.enrolled,
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      payload: {
        userId: user.id,
        userEmail: user.email,
        secretId: insertSecretOutcome.id,
        recoveryCodesCount: recoveryCodes.length,
        recoveryCodesBatchId: batchId,
        encryptionKeyId: encrypted.encryptionKeyId,
        enrolledAt: enrolledAt.toISOString(),
        requestedIp,
      },
      auditReason: `User ${user.email} enrolled 2FA (secretId=${insertSecretOutcome.id}; batchId=${batchId})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.two_factor',
      level: 'info',
      message: `user.two_factor.enrolled userId=${user.id}`,
      data: {
        userId: user.id,
        secretId: insertSecretOutcome.id,
        recoveryCodesBatchId: batchId,
      },
    });

    logger.info('user.two_factor.enrolled', {
      user_id: user.id,
      secret_id: insertSecretOutcome.id,
      recovery_codes_batch_id: batchId,
    });

    return {
      ok: true,
      kind: 'enrollment_verified',
      recoveryCodes,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor.enroll.verify' } });
    return toVerifyError(err);
  }
}

// ---------------------------------------------------------------------------
// Turnstile verify helper — inlined to keep this file self-contained.
// Future consolidation (after N=2+ consumers settles) will lift into a
// shared @/lib helper.
// ---------------------------------------------------------------------------

async function verifyTurnstileOrThrow(opts: {
  token: string;
  remoteIp: string | undefined;
  expectedAction: string;
}): Promise<void> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    throw new TurnstileVerificationFailedError(['secret-not-configured']);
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
    Sentry.captureException(err, { tags: { area: 'turnstile_verify_fetch' } });
    throw new TurnstileVerificationFailedError(['verify-fetch-failed']);
  }

  if (!body.success) {
    throw new TurnstileVerificationFailedError(body['error-codes'] ?? []);
  }
  if (body.action && body.action !== opts.expectedAction) {
    throw new TurnstileVerificationFailedError(['action-mismatch']);
  }
}

const toEnrollError = makeActionErrorMapper(
  [
    TurnstileMissingTokenError,
    TurnstileVerificationFailedError,
    TwoFactorAlreadyEnrolledError,
    TwoFactorMisconfiguredError,
  ],
  {
    name: 'TwoFactorEnrollUnknownError',
    message:
      'Could not start two-factor enrollment. Please try again, or contact support@example.com if the issue persists.',
  }
);

const toVerifyError = makeActionErrorMapper(
  [
    TurnstileMissingTokenError,
    TurnstileVerificationFailedError,
    TwoFactorRateLimitedError,
    TwoFactorEnrollmentInvalidPayloadError,
    TwoFactorEnrollmentVerifyFailedError,
    TwoFactorEnrollmentPersistFailedError,
    TwoFactorMisconfiguredError,
    TwoFactorAlreadyEnrolledError,
  ],
  {
    name: 'TwoFactorEnrollVerifyUnknownError',
    message:
      'Could not complete two-factor enrollment. Please try again, or contact support@example.com if the issue persists.',
  }
);
