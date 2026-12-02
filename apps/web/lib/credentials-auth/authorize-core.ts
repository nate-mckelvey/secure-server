/**
 * apps/web/lib/credentials-auth/authorize-core.ts
 *
 * S255 Path PE-2 — the testable heart of the Credentials provider's
 * authorize() callback. ALL collaborators are injected (db loaders,
 * verify core, rate limit, security-event + audit writers, clock), so
 * the full decision matrix is unit-tested without Auth.js, Redis, or a
 * DB. The production dependency bundle lives in credentials-provider.ts.
 *
 * CONTRACT (enumeration-safe): every failure path returns null — Auth.js
 * turns null into the uniform CredentialsSignin error, and the sign-in
 * page renders ONE message for all of {unknown email, no credential,
 * wrong password, locked out, deleted user, junk stored format}. A
 * dummy bcrypt verify runs on the no-account/deleted/locked/junk-format
 * paths so the response-time difference between every deny outcome stays
 * in the noise: every deny path spends exactly one bcrypt-cost verify (a
 * bcrypt mismatch already spent it on its real compare).
 *
 * NEVER throws — an unexpected error is swallowed to null (deny) after
 * the security-event write, so a DB blip can't surface a 500 through the
 * Auth.js callback route (the S164 lesson: auth-path errors in prod are
 * outage-shaped).
 *
 * SECURITY (S88 class): the password and the stored hash NEVER enter
 * security_events / audit_log payloads — userId, scheme labels, and
 * counters only. The submitted email is also kept out of payloads
 * (recipient-PII rule); the userId is the durable join key.
 */

import {
  applyFailedLoginAttempt,
  isCredentialLocked,
  normalizeCredentialsEmail,
  type VerifyPasswordOutcome,
} from '@client/shared';
import type {
  CredentialsLoginAccount,
  FindCredentialsLoginAccountResult,
  PersistCredentialsLoginStateResult,
} from '@client/db';

import type { PerIpRateLimitOutcome } from '../rate-limit/per-ip';

// ---------------------------------------------------------------------------
// TYPES
// ---------------------------------------------------------------------------

/** What authorize() hands back to Auth.js — mirrors the Google-path user
 *  shape so the JWT (token.sub = id) and every requireClient/requireFounder
 *  helper work unchanged. */
export interface AuthorizedCredentialsUser {
  id: string;
  email: string;
  name: string | null;
  image: string | null;
}

export interface CredentialsSecurityEvent {
  eventType: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  payload: Record<string, unknown>;
  actorUserId?: number;
}

export interface CredentialsAuditEntry {
  actionType: string;
  actorUserId?: number;
  payload: Record<string, unknown>;
}

export interface AuthorizeCredentialsDeps {
  findAccount: (emailLowercased: string) => Promise<FindCredentialsLoginAccountResult>;
  verifyPassword: (opts: {
    password: string;
    storedHash: string;
  }) => Promise<VerifyPasswordOutcome>;
  persistFailure: (opts: {
    credentialId: number;
    failedAttemptCount: number;
    lockedUntil: Date | null;
    now: Date;
  }) => Promise<PersistCredentialsLoginStateResult>;
  resetFailures: (opts: {
    credentialId: number;
    now: Date;
  }) => Promise<PersistCredentialsLoginStateResult>;
  checkRateLimit: (xForwardedFor: string | null) => Promise<PerIpRateLimitOutcome>;
  recordSecurityEvent: (event: CredentialsSecurityEvent) => Promise<void>;
  writeAudit: (entry: CredentialsAuditEntry) => Promise<void>;
  now: () => Date;
}

export interface AuthorizeCredentialsInput {
  email: unknown;
  password: unknown;
  xForwardedFor: string | null;
}

// A real bcrypt hash of a 256-bit random string nobody knows. Verified
// against on the no-account / deleted / locked / junk-format paths purely
// to equalize timing with the real-verify path; the result is ALWAYS
// discarded.
const TIMING_EQUALIZER_BCRYPT_HASH = '$2b$10$N9qo8uLOickgx2ZMRZoMye.IjZAgcfl7p92ldGxad68LJZdL17lhW';

// ---------------------------------------------------------------------------
// CORE
// ---------------------------------------------------------------------------

export async function authorizeCredentialsCore(
  input: AuthorizeCredentialsInput,
  deps: AuthorizeCredentialsDeps
): Promise<AuthorizedCredentialsUser | null> {
  try {
    return await authorizeInner(input, deps);
  } catch (error) {
    // Defensive outer ring — authorizeInner's collaborators all return
    // discriminated outcomes, so reaching here is a bug; deny + record.
    try {
      await deps.recordSecurityEvent({
        eventType: 'auth.credentials_signin_unexpected_error',
        severity: 'medium',
        payload: { message: error instanceof Error ? error.message : String(error) },
      });
    } catch {
      // Last-resort swallow: never throw into the Auth.js callback route.
    }
    return null;
  }
}

async function authorizeInner(
  input: AuthorizeCredentialsInput,
  deps: AuthorizeCredentialsDeps
): Promise<AuthorizedCredentialsUser | null> {
  const email = normalizeCredentialsEmail(input.email);
  const password = typeof input.password === 'string' ? input.password : '';
  if (!email || password.length === 0) {
    return null; // malformed submission — uniform deny, no event noise
  }

  // Outer ring: per-IP rate limit (credential-stuffing defense); only
  // 'limited' refuses. The per-account lockout below is the inner defense.
  const rate = await deps.checkRateLimit(input.xForwardedFor);
  if (!rate.ok) {
    await deps.recordSecurityEvent({
      eventType: 'auth.credentials_signin_rate_limited',
      severity: 'low',
      payload: { retryAfterSeconds: rate.retryAfterSeconds },
    });
    return null;
  }

  const lookup = await deps.findAccount(email);
  if (!lookup.ok) {
    // DB unavailable — fail CLOSED (deny) + flag for the operator.
    await deps.recordSecurityEvent({
      eventType: 'auth.credentials_signin_lookup_failed',
      severity: 'medium',
      payload: {},
    });
    return null;
  }

  const account = lookup.account;
  if (!account || account.userDeletedAt !== null) {
    await deps.verifyPassword({ password, storedHash: TIMING_EQUALIZER_BCRYPT_HASH });
    await deps.recordSecurityEvent({
      eventType: 'auth.credentials_signin_failure',
      severity: 'low',
      payload: { reason: account ? 'deleted_user' : 'unknown_account' },
      actorUserId: account?.userId,
    });
    return null;
  }

  const now = deps.now();
  if (isCredentialLocked(account, now)) {
    await deps.verifyPassword({ password, storedHash: TIMING_EQUALIZER_BCRYPT_HASH });
    await deps.recordSecurityEvent({
      eventType: 'auth.credentials_signin_locked',
      severity: 'low',
      payload: { failedAttemptCount: account.failedAttemptCount },
      actorUserId: account.userId,
    });
    return null;
  }

  const verify = await deps.verifyPassword({ password, storedHash: account.passwordHash });

  if (!verify.ok && verify.kind === 'unsupported_format') {
    // Row corruption or a pre-bcrypt hash — operator signal, uniform user deny.
    await deps.verifyPassword({ password, storedHash: TIMING_EQUALIZER_BCRYPT_HASH });
    await deps.recordSecurityEvent({
      eventType: 'auth.credentials_signin_unsupported_format',
      severity: 'medium',
      payload: {},
      actorUserId: account.userId,
    });
    return null;
  }

  if (!verify.ok) {
    const applied = applyFailedLoginAttempt(account, now);
    await deps.persistFailure({
      credentialId: account.credentialId,
      failedAttemptCount: applied.failedAttemptCount,
      lockedUntil: applied.lockedUntil,
      now,
    });
    if (applied.lockedNow) {
      await deps.recordSecurityEvent({
        eventType: 'auth.credentials_lockout',
        severity: 'medium',
        payload: { failedAttemptCount: applied.failedAttemptCount },
        actorUserId: account.userId,
      });
      await deps.writeAudit({
        actionType: 'auth.credentials_lockout',
        actorUserId: account.userId,
        payload: { failedAttemptCount: applied.failedAttemptCount },
      });
    } else {
      await deps.recordSecurityEvent({
        eventType: 'auth.credentials_signin_failure',
        severity: 'low',
        payload: { reason: 'mismatch', failedAttemptCount: applied.failedAttemptCount },
        actorUserId: account.userId,
      });
    }
    return null;
  }

  // SUCCESS — bookkeeping failures past this point never block the
  // sign-in (availability over bookkeeping), but each is flagged.
  const reset = await deps.resetFailures({ credentialId: account.credentialId, now });
  if (!reset.ok) {
    await deps.recordSecurityEvent({
      eventType: 'auth.credentials_signin_bookkeeping_failed',
      severity: 'medium',
      payload: { step: 'reset_failures' },
      actorUserId: account.userId,
    });
  }

  await deps.recordSecurityEvent({
    eventType: 'auth.credentials_signin_success',
    severity: 'low',
    payload: { scheme: verify.scheme },
    actorUserId: account.userId,
  });

  return {
    id: String(account.userId),
    email: account.email,
    name: account.name,
    image: account.image,
  };
}

export { TIMING_EQUALIZER_BCRYPT_HASH as __TIMING_EQUALIZER_HASH_FOR_TESTS };

// Re-exported so the provider module + tests share one definition.
export type { CredentialsLoginAccount };
