/**
 * apps/web/lib/credentials-auth/set-password-core.ts
 *
 * S299 — the pure, testable heart of the TEAM SET-PASSWORD path: the last
 * code blocker before credentials (email+password) login can go live for the
 * staff team. The Credentials provider + bcrypt +
 * forgot/reset + per-IP rate-limit + lockout are BUILT + DORMANT (Path PE
 * S255–S256, proven end-to-end S278); the ONLY thing that creates
 * `user_credentials` rows today is the legacy-client bulk migration. Migrated
 * clients are therefore code-complete (flag-flip only), but the team
 * (Google-only, no credential row) needs a way to STAGE a password.
 *
 * This core is the credential-write half of the founder-gated admin
 * set-password Server Action (apps/web/app/admin/users/actions.ts). ALL
 * collaborators are injected (hash, the user_credentials upsert, the reset-
 * token invalidator, clock) so the validation + idempotent-upsert + token-
 * invalidation logic is unit-tested without bcrypt cost, a DB, or Redis. The
 * web-auth gating (requireFounder / founder-protection / type-to-confirm /
 * rate-limit) lives in the Server Action; the audit + Sentry + logger
 * observability lives there too. This module makes ZERO observability calls.
 *
 * SINGLE-WRITER (no fork): the credential write goes through the EXACT same
 * `upsertUserCredentialBcrypt` the PE-3 reset flow uses (INSERT-or-UPDATE on
 * the user_id UNIQUE key; always lands hash_scheme='bcrypt'; clears the
 * lockout state). A team user who later signs in by password takes the
 * bcrypt verify path. There is no second hashing impl.
 *
 * DORMANCY: staging a password is meaningful even while
 * CREDENTIALS_LOGIN_ENABLED is unset — it just writes the row; login stays
 * Google-only until the founder-gated flag flip. So this core is NOT flag-gated
 * (the deliberate difference from the user-facing reset action, which refuses
 * while dormant). The Server Action is founder-gated regardless of the flag.
 *
 * NO SESSION BUMP: setting a password is ADDITIVE provisioning — it must NOT
 * invalidate the target's live Google sessions. The orthogonal
 * "revoke sessions" need is served by the existing admin force-reauth action.
 *
 * RE-SET = ROTATE + INVALIDATE (mirrors reset step 6): a re-set is an
 * idempotent upsert (`created:false`); afterward every outstanding
 * credentials_password_reset token for the user is soft-invalidated so a
 * previously-mailed reset link can't silently override the just-set password.
 *
 * NEVER throws; NEVER logs or echoes the password or the stored hash (S88
 * class) — outcomes carry booleans + counts only.
 */

import { CREDENTIALS_PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH } from '@client/shared';
import type { ExpireOutstandingTokensOutcome, UpsertUserCredentialResult } from '@client/db';

// ---------------------------------------------------------------------------
// TYPES
// ---------------------------------------------------------------------------

export interface SetUserPasswordInput {
  /** Resolved + validated target user id (the Server Action coerces this). */
  userId: number;
  password: unknown;
  passwordConfirm: unknown;
}

export interface SetUserPasswordDeps {
  hashPassword: (password: string) => Promise<string>;
  upsertCredential: (opts: {
    userId: number;
    passwordHash: string;
    now: Date;
  }) => Promise<UpsertUserCredentialResult>;
  /** Soft-invalidate every outstanding credentials_password_reset token for
   *  the user. Best-effort: its failure does NOT fail the set (the password
   *  IS already live). The prod wiring expires ALL of them (no exclusion). */
  expireResetTokens: (opts: {
    userId: number;
    now: Date;
  }) => Promise<ExpireOutstandingTokensOutcome>;
  now: () => Date;
}

export type SetUserPasswordOutcome =
  | {
      ok: true;
      /** true = a new user_credentials row was inserted; false = an existing
       *  row was rotated (idempotent re-set). */
      created: boolean;
      /** Count of outstanding reset tokens invalidated, or null if the
       *  best-effort invalidation step itself failed (non-fatal). */
      outstandingResetTokensExpired: number | null;
    }
  | { ok: false; kind: 'validation'; message: string }
  | { ok: false; kind: 'persist_failed' };

// ---------------------------------------------------------------------------
// CORE
// ---------------------------------------------------------------------------

/**
 * Validate + stage a bcrypt password for a user. Pure over the injected deps;
 * never throws. Validation mirrors the PE-3 reset action exactly
 * (CREDENTIALS_PASSWORD_MIN_LENGTH … PASSWORD_MAX_LENGTH; confirm-field match)
 * so the team set-password policy is identical to the reset policy.
 */
export async function setUserPasswordCore(
  input: SetUserPasswordInput,
  deps: SetUserPasswordDeps
): Promise<SetUserPasswordOutcome> {
  const password = typeof input.password === 'string' ? input.password : '';
  const passwordConfirm = typeof input.passwordConfirm === 'string' ? input.passwordConfirm : '';

  // ---- Validation (before ANY work) ----
  if (password.length < CREDENTIALS_PASSWORD_MIN_LENGTH) {
    return {
      ok: false,
      kind: 'validation',
      message: `Password must be at least ${CREDENTIALS_PASSWORD_MIN_LENGTH} characters.`,
    };
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return {
      ok: false,
      kind: 'validation',
      message: `Password must be at most ${PASSWORD_MAX_LENGTH} characters.`,
    };
  }
  if (password !== passwordConfirm) {
    return { ok: false, kind: 'validation', message: 'Passwords do not match.' };
  }

  const now = deps.now();

  // ---- Hash (length is guaranteed in-range above, so this can't throw the
  //      RangeError; the try is a defensive never-throw ring anyway) ----
  let passwordHash: string;
  try {
    passwordHash = await deps.hashPassword(password);
  } catch {
    return { ok: false, kind: 'persist_failed' };
  }

  // ---- Upsert via the SAME single-writer the reset flow uses ----
  const upsert = await deps.upsertCredential({ userId: input.userId, passwordHash, now });
  if (!upsert.ok) {
    return { ok: false, kind: 'persist_failed' };
  }

  // ---- Best-effort: invalidate outstanding reset tokens (mirrors reset
  //      step 6). Its failure does NOT fail the set — the password is live. ----
  let outstandingResetTokensExpired: number | null = null;
  const expire = await deps.expireResetTokens({ userId: input.userId, now });
  if (expire.ok) {
    outstandingResetTokensExpired = expire.expiredCount;
  }

  return { ok: true, created: upsert.created, outstandingResetTokensExpired };
}
