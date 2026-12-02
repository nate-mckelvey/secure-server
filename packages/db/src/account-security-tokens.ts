/**
 * packages/db/src/account-security-tokens.ts
 *
 * P15-65f-user-facing-force-reauth / S97 — Schema-adjacent helper for the
 * `account_security_tokens` table. TENTH schema-adjacent helper. Closes
 * carry-68.
 *
 * S104 — Migrated `insertAccountSecurityToken` onto the S102/S103 helper-
 * builder factory. The 3 other surfaces stay INLINE per S104 codification
 * (see INLINE-RATIONALE blocks below).
 *
 * Why this exists here (and not inline at the call site):
 *   - Single source of truth for the INSERT + REDEEM SQL across both the
 *     request Server Action (token mint) AND the confirm Server Action
 *     (token redeem + session bump).
 *   - The redeem path uses a discriminated outcome (ok / already_redeemed
 *     / expired / not_found) — wrapping it in a helper keeps the page
 *     code focused on UX rendering rather than result discrimination.
 *   - Tenant-scope bypass via adminScopedQuery is required because the
 *     URL-supplied token doesn't carry the user's session; the helper wraps
 *     correctly per the require-tenant-scope rule.
 *
 * Single-writer / single-redeemer contract:
 *   - INSERT path: ONLY `requestSelfServiceForceReauthAction`
 *     (apps/web/app/account/security/actions.ts).
 *   - UPDATE (redeem) path: ONLY `confirmSelfServiceForceReauthAction`
 *     (apps/web/app/account/security/confirm/actions.ts).
 *   - SELECT path: the GET-confirm page loader
 *     (apps/web/lib/account-security-token-loader.ts) for status-check-only,
 *     pre-redeem (email-client-prefetch defense per S95 codification).
 */

import { adminScopedQuery } from '@client/shared';
import { and, eq, gt, isNotNull, isNull, lt, ne } from 'drizzle-orm';

import { db, accountSecurityTokens } from './index';
import type {
  AccountSecurityToken,
  AccountSecurityTokenKind,
  AccountSecurityRequestSource,
} from './schema';
import { buildCrudHelpers } from './helper-builder';

// ---------------------------------------------------------------------------
// Factory-built CRUD surface (S102 helper-builder; S104 N=3 consumer).
// Only `insertOne` is used at this surface; the redeem + lookup + cleanup
// surfaces are bespoke (see INLINE-RATIONALE below).
// ---------------------------------------------------------------------------

const crud = buildCrudHelpers<typeof accountSecurityTokens, AccountSecurityToken>({
  reasonPrefix: 'account_security_token',
  table: accountSecurityTokens,
  primaryKeyColumn: accountSecurityTokens.id,
  // No soft-delete on this table; the redeem is the lifecycle event. Pass
  // primary key as the soft-delete column to satisfy the factory's typed
  // shape — the factory's soft-delete surfaces are not used here, so the
  // value is inert. Same for tenantColumn (we key by tokenHash, not user).
  softDeleteColumn: accountSecurityTokens.redeemedAt,
  softDeleteJsKey: 'redeemedAt',
  tenantColumn: accountSecurityTokens.userId,
});

// ---------------------------------------------------------------------------
// INSERT — called by the request Server Action. Factory's insertOne.
// ---------------------------------------------------------------------------

export interface InsertAccountSecurityTokenOptions {
  /** SHA-256 hex of the freshly-minted plaintext (NEVER the plaintext). */
  hash: string;
  /** Owning user id. */
  userId: number;
  /** S97 enum — only 'self_service_force_reauth' at this session. */
  kind: AccountSecurityTokenKind;
  /** S97 enum — only 'self_service' at this session. */
  requestSource: AccountSecurityRequestSource;
  /** Truncated request-time client IP (/16 IPv4 or /48 IPv6) — null when header absent. */
  requestedIp: string | null;
  /** Moment of mint. */
  issuedAt: Date;
  /** issuedAt + ACCOUNT_SECURITY_TOKEN_EXPIRY_HOURS. */
  expiresAt: Date;
}

export type InsertAccountSecurityTokenResult =
  | { ok: true; id: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * INSERT a fresh `account_security_tokens` row. Never throws — all failure
 * paths return the discriminated outcome (S64 Resend wrapper precedent;
 * matches S95 email-unsubscribe-tokens helper shape).
 */
export async function insertAccountSecurityToken(
  opts: InsertAccountSecurityTokenOptions
): Promise<InsertAccountSecurityTokenResult> {
  return crud.insertOne({
    tokenHash: opts.hash,
    userId: opts.userId,
    kind: opts.kind,
    requestSource: opts.requestSource,
    requestedIp: opts.requestedIp,
    issuedAt: opts.issuedAt,
    expiresAt: opts.expiresAt,
    createdAt: opts.issuedAt,
  });
}

// ---------------------------------------------------------------------------
// REDEEM — INLINE-RATIONALE: atomic UPDATE-then-SELECT shape with custom-key
//   lookup (tokenHash). The factory has no canonical surface for this race-
//   safe two-phase redeem; codified at S103 as bespoke per consumer (see
//   helper-builder.ts header comment block).
// Called by the confirm Server Action on POST.
// ---------------------------------------------------------------------------

export interface RedeemAccountSecurityTokenOptions {
  /** SHA-256 hex of the URL-supplied plaintext token. */
  hash: string;
  /** Moment of redeem (Server Action invocation time). */
  redeemedAt: Date;
  /** Truncated redeem-time IPv4 (/16) or IPv6 (/48) — null when header absent. */
  redeemedIp: string | null;
}

export type RedeemAccountSecurityTokenOutcome =
  | { kind: 'ok'; token: AccountSecurityToken; previousRedeemedAt: null }
  | { kind: 'already_redeemed'; token: AccountSecurityToken; previousRedeemedAt: Date }
  | { kind: 'expired'; token: AccountSecurityToken }
  | { kind: 'not_found' };

/**
 * Atomic redeem. Issues a guarded UPDATE first (only succeeds when the
 * token is unredeemed AND unexpired); then SELECTs the row to discriminate
 * the outcome. Mirrors S95 `redeemUnsubscribeTokenByHash` shape verbatim
 * — race-safe; idempotent on revisits.
 *
 * Discriminated outcomes:
 *   - `ok` — first valid redeem. Token row returned with redeemedAt set.
 *     Caller (the confirm Server Action) should now bump
 *     users.session_version_bumped_at = NOW() for the owning user_id.
 *   - `already_redeemed` — row found with redeemed_at already set; the
 *     visitor is revisiting (or another tab redeemed). Idempotent.
 *   - `expired` — row exists, unredeemed, but expiresAt is in the past.
 *   - `not_found` — no row matches the hash. Invalid OR never-existed token.
 *
 * Never throws on the happy path — DB unavailability propagates through
 * the adminScopedQuery wrap.
 */
export async function redeemAccountSecurityTokenByHash(
  opts: RedeemAccountSecurityTokenOptions
): Promise<RedeemAccountSecurityTokenOutcome> {
  // Phase 1 — atomic UPDATE attempt. Only succeeds when the token is
  // unredeemed AND unexpired AT THE MOMENT THE UPDATE LANDS. Race-safe.
  const updateResult = await adminScopedQuery(
    'redeem_account_security_token.atomic_update',
    async () =>
      db
        .update(accountSecurityTokens)
        .set({
          redeemedAt: opts.redeemedAt,
          redeemedIp: opts.redeemedIp,
        })
        .where(
          and(
            eq(accountSecurityTokens.tokenHash, opts.hash),
            isNull(accountSecurityTokens.redeemedAt),
            gt(accountSecurityTokens.expiresAt, opts.redeemedAt)
          )
        )
  );
  const affected = extractAffectedRows(updateResult);

  // Phase 2 — load the row to discriminate.
  const rows = await adminScopedQuery(
    'redeem_account_security_token.discriminate_outcome',
    async () =>
      db
        .select()
        .from(accountSecurityTokens)
        .where(eq(accountSecurityTokens.tokenHash, opts.hash))
        .limit(1)
  );

  const row = rows[0];
  if (!row) return { kind: 'not_found' };

  if (affected > 0) {
    // We won the redeem race — first valid redeemer. Return the row.
    return { kind: 'ok', token: row, previousRedeemedAt: null };
  }

  // UPDATE didn't affect — discriminate the why.
  if (row.redeemedAt !== null && row.redeemedAt !== undefined) {
    return {
      kind: 'already_redeemed',
      token: row,
      previousRedeemedAt: row.redeemedAt,
    };
  }

  if (row.expiresAt.getTime() <= opts.redeemedAt.getTime()) {
    return { kind: 'expired', token: row };
  }

  // Defensive — shouldn't reach here under normal semantics. Return
  // not_found rather than ok so the page surfaces an invalid-link message
  // (better fail-safe than fail-permissive).
  return { kind: 'not_found' };
}

// ---------------------------------------------------------------------------
// LOOKUP — INLINE-RATIONALE: custom-key (tokenHash) lookup with discriminated
//   status outcome (4-way: valid / already_redeemed / expired / not_found).
//   The factory's `findByPK` is pk-keyed and returns a nullable row; doesn't
//   model discriminated status. Stays inline.
// Called by the GET-confirm page-side loader to pre-render the confirm form
// WITHOUT mutating (email-client-prefetch defense per S95 codification).
// Pure read.
// ---------------------------------------------------------------------------

export type LookupAccountSecurityTokenOutcome =
  | { status: 'valid'; token: AccountSecurityToken }
  | { status: 'already_redeemed'; token: AccountSecurityToken; previousRedeemedAt: Date }
  | { status: 'expired'; token: AccountSecurityToken }
  | { status: 'not_found' };

/**
 * Look up a token row by SHA-256 hash WITHOUT mutating. Used by the GET-
 * confirm page to discriminate which UI to render BEFORE the user clicks
 * Confirm (per S95 Q1 codification — Gmail / Outlook email-client-
 * prefetching would auto-redeem a GET-only confirm link; the GET phase
 * MUST be pure read).
 */
export async function lookupAccountSecurityTokenStatusByHash(opts: {
  hash: string;
  now: Date;
}): Promise<LookupAccountSecurityTokenOutcome> {
  const rows = await adminScopedQuery('lookup_account_security_token.select', async () =>
    db
      .select()
      .from(accountSecurityTokens)
      .where(eq(accountSecurityTokens.tokenHash, opts.hash))
      .limit(1)
  );

  const row = rows[0];
  if (!row) return { status: 'not_found' };

  if (row.redeemedAt !== null && row.redeemedAt !== undefined) {
    return {
      status: 'already_redeemed',
      token: row,
      previousRedeemedAt: row.redeemedAt,
    };
  }

  if (row.expiresAt.getTime() <= opts.now.getTime()) {
    return { status: 'expired', token: row };
  }

  return { status: 'valid', token: row };
}

// ---------------------------------------------------------------------------
// OUTSTANDING-TOKEN INVALIDATION — INLINE-RATIONALE: bespoke WHERE shape
//   (user_id + kind + unredeemed + unexpired + id-exclusion). S256 PE-3 NEW.
//
// Called by `resetCredentialsPasswordAction` after a successful password
// reset: every OTHER outstanding token of the same kind for the same user
// is soft-invalidated by clamping expires_at to `now`. Soft-expiry (NOT
// DELETE) is deliberate:
//   - the rows stay as forensic signal (consistent with the cleanup
//     doctrine below — unredeemed rows are never deleted);
//   - a later redeem attempt on an invalidated token lands in the
//     existing 'expired' discriminated outcome → the surface's uniform
//     invalid-link copy, no new outcome kind needed;
//   - the atomic-redeem guard (expires_at > now) makes the clamp race-
//     safe against a concurrent redeem of a sibling token.
// ---------------------------------------------------------------------------

export type ExpireOutstandingTokensOutcome =
  | { ok: true; expiredCount: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * Soft-invalidate (expires_at = now) every outstanding (unredeemed,
 * unexpired) token of `kind` for `userId`, excluding `excludeTokenId`
 * (the just-redeemed row). Idempotent; never throws.
 */
export async function expireOutstandingAccountSecurityTokensForUser(opts: {
  userId: number;
  kind: AccountSecurityTokenKind;
  excludeTokenId: number;
  now: Date;
}): Promise<ExpireOutstandingTokensOutcome> {
  let updateResult: unknown;
  try {
    updateResult = await adminScopedQuery(
      'account_security_tokens.expire_outstanding_for_user',
      async () =>
        db
          .update(accountSecurityTokens)
          .set({ expiresAt: opts.now })
          .where(
            and(
              eq(accountSecurityTokens.userId, opts.userId),
              eq(accountSecurityTokens.kind, opts.kind),
              isNull(accountSecurityTokens.redeemedAt),
              gt(accountSecurityTokens.expiresAt, opts.now),
              ne(accountSecurityTokens.id, opts.excludeTokenId)
            )
          )
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
  return { ok: true, expiredCount: extractAffectedRows(updateResult) };
}

// ---------------------------------------------------------------------------
// CLEANUP — INLINE-RATIONALE: bespoke WHERE shape (redeemed_at IS NOT NULL
//   AND expires_at < cutoff). The factory's `hardDeleteAllByOwner` is keyed
//   by tenant only; doesn't model the cutoff + redeemed filter. Stays inline.
//
// S100 NEW. Called by the apps/worker cleanup-tokens orchestrator
// (carry-94 closure). DELETEs redeemed rows whose expires_at is older than
// the cutoff. Used rows (redeemed_at IS NOT NULL) ARE candidates for delete
// because the redeem-event is already on audit_log (forever-append); the
// row's only purpose post-redeem is preventing re-redeem within the expiry
// window, and that's irrelevant past expiry.
//
// Idempotent: re-run with no new expired-redeemed rows affects 0 rows.
// Retention window per S100 Q-batch sign-off:
//   CLEANUP_TOKENS_ACCOUNT_SECURITY_RETENTION_DAYS = 90 days
// ---------------------------------------------------------------------------

export type DeleteExpiredRedeemedTokensOutcome =
  | { ok: true; deletedRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

/**
 * DELETE redeemed account_security_tokens rows whose expires_at is older than
 * `cutoff`. Caller is the apps/worker cleanup-tokens orchestrator (S100). Pure
 * idempotent batch DELETE.
 *
 * Guards:
 *   - redeemed_at IS NOT NULL — only fully-consumed rows are eligible. Unused
 *     (mis-typed, never-clicked) tokens past expiry are KEPT as forensic
 *     signal — an audit-trail clue if a user later reports never receiving
 *     the email.
 *   - expires_at < cutoff — windows the action to rows whose value has
 *     decayed past usefulness.
 *
 * Test parity assertions:
 *   - Returns deletedRows=N for N matching rows.
 *   - Returns deletedRows=0 on idempotent retry (re-run with same cutoff
 *     after first successful run; matching rows are gone).
 *   - DOES NOT touch rows with redeemed_at IS NULL even if expired (forensic
 *     preservation).
 *   - DOES NOT touch rows with expires_at >= cutoff even if redeemed.
 */
export async function deleteExpiredRedeemedTokensOlderThan(opts: {
  cutoff: Date;
}): Promise<DeleteExpiredRedeemedTokensOutcome> {
  let deleteResult: unknown;
  try {
    deleteResult = await adminScopedQuery(
      'cleanup_tokens.account_security_tokens.delete_expired_redeemed',
      async () =>
        db
          .delete(accountSecurityTokens)
          .where(
            and(
              isNotNull(accountSecurityTokens.redeemedAt),
              lt(accountSecurityTokens.expiresAt, opts.cutoff)
            )
          )
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
  return { ok: true, deletedRows: extractAffectedRows(deleteResult) };
}

// ---------------------------------------------------------------------------
// Internals (mirror email-unsubscribe-tokens internals)
// ---------------------------------------------------------------------------

function extractAffectedRows(updateResult: unknown): number {
  if (!Array.isArray(updateResult) || updateResult.length === 0) return 0;
  const head = updateResult[0];
  if (!head || typeof head !== 'object' || !('affectedRows' in head)) return 0;
  const n = (head as { affectedRows?: number }).affectedRows;
  return typeof n === 'number' && n >= 0 ? n : 0;
}
