/**
 * apps/web/app/account/security/confirm/actions.ts
 *
 * P15-65f-user-facing-force-reauth / S97 — Confirm-phase Server Action for
 * the user-facing self-service force-reauthentication surface. The
 * POST-redeem half of the GET-confirm + POST-redeem flow per S95 Q1
 * codification. Closes carry-68.
 *
 * Flow:
 *   1. Read token from form data; hash via @client/shared/crypto.
 *   2. Atomic redeem via the schema-adjacent helper
 *      (race-safe UPDATE-then-SELECT per S95 codification).
 *   3. On ok: atomically UPDATE users.session_version_bumped_at = NOW()
 *      for the token's owning user_id. Now ALL JWTs for that user with
 *      authTime < bumped_at are revoked (S93 isJwtRevoked semantics).
 *   4. Renew the current device's authTime (lib/session-updates.ts) so the
 *      originating tab survives the bump. SAME-SESSION-PRESERVATION
 *      pattern element NEW at S97 per the owner's sign-off.
 *   5. Audit row `user.session.force_reauth.confirmed` — defense-in-depth
 *      payload INCLUDES userId + tokenId + redeemedIp + previousBumpedAt;
 *      EXCLUDES userEmail (already on the .requested row from the request
 *      action; redundant on confirm) + plaintext token.
 *   6. Sentry INFO breadcrumb + revalidatePath the /account/security
 *      surface.
 *   7. Return the discriminated success / error result.
 *
 * Public-facing — NO requireSignedInUser on the redeem path. The whole
 * point of an email-confirm flow is that the user is identified by token
 * possession (proof of email control), not by session presence. The
 * /account/security/confirm route is added to the middleware
 * PUBLIC_PREFIXES so unauthenticated callers can complete the redeem
 * if their session has already been signed out (e.g., they cleared
 * cookies after requesting). The redeem then revokes whatever sessions
 * remain.
 *
 * However: when the action is invoked from a signed-in session (the
 * common case — user requests + confirms on the same device while
 * staying signed-in), we DO renew that session's authTime. When invoked
 * from an unauthenticated context (no current session) the renewal is a
 * no-op and the user can re-sign-in normally.
 */

'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

import { auditLog } from '@/lib/audit-log';
import { checkPerIpRateLimit } from '@/lib/rate-limit/per-ip';
import { renewSessionAuthTime } from '@/lib/session-updates';
import {
  adminScopedQuery,
  hashAccountSecurityToken,
  logger,
  truncateClientIp,
} from '@client/shared';
import { db, users, redeemAccountSecurityTokenByHash, eq } from '@client/db';

import {
  ForceReauthConfirmPerIpRateLimitedError,
  ForceReauthSessionBumpFailedError,
  ForceReauthTokenExpiredError,
  ForceReauthTokenNotFoundError,
  MissingForceReauthTokenError,
  type SerializedConfirmForceReauthResult,
} from '../_lib/action-types';
import { makeActionErrorMapper } from '@/lib/action-errors';

const REVALIDATE_PATH = '/account/security';

export async function confirmSelfServiceForceReauthAction(
  _prev: SerializedConfirmForceReauthResult | undefined,
  formData: FormData
): Promise<SerializedConfirmForceReauthResult> {
  try {
    const tokenRaw = formData.get('token');
    if (typeof tokenRaw !== 'string' || tokenRaw.trim().length === 0) {
      throw new MissingForceReauthTokenError();
    }
    const plaintext = tokenRaw.trim();
    const hash = hashAccountSecurityToken(plaintext);

    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const redeemedIp = truncateClientIp(xff);

    // S99 — per-IP rate-limit outer ring (carry-87 closes). Fail-open on
    // Redis-dormant per S97 codification. Runs BEFORE DB work.
    const ipRateOutcome = await checkPerIpRateLimit({
      surface: 'force_reauth_confirm',
      xForwardedFor: xff,
    });
    if (!ipRateOutcome.ok && ipRateOutcome.kind === 'limited') {
      Sentry.addBreadcrumb({
        category: 'rate_limit',
        level: 'warning',
        message: `per_ip_force_reauth_confirm.limited retryAfter=${ipRateOutcome.retryAfterSeconds}`,
        data: { truncatedIp: redeemedIp, retryAfterSeconds: ipRateOutcome.retryAfterSeconds },
      });
      throw new ForceReauthConfirmPerIpRateLimitedError(ipRateOutcome.retryAfterSeconds);
    }

    const now = new Date();
    const outcome = await redeemAccountSecurityTokenByHash({
      hash,
      redeemedAt: now,
      redeemedIp,
    });

    if (outcome.kind === 'not_found') {
      throw new ForceReauthTokenNotFoundError();
    }

    if (outcome.kind === 'expired') {
      throw new ForceReauthTokenExpiredError(outcome.token.expiresAt);
    }

    const token = outcome.token;

    if (outcome.kind === 'ok') {
      // ---- Bump session_version_bumped_at for the owning user ----
      // Race semantics: the atomic redeem already won; the bump is
      // serialized after. Other concurrent reads see the updated
      // bumped_at on their next protected-route hit and redirect.
      try {
        await adminScopedQuery('user.session.force_reauth.bump_session_version', async () =>
          db
            .update(users)
            .set({ sessionVersionBumpedAt: now, updatedAt: now })
            .where(eq(users.id, token.userId))
        );
      } catch (helperErr) {
        const cause = helperErr instanceof Error ? helperErr.message : undefined;
        throw new ForceReauthSessionBumpFailedError(token.userId, cause);
      }

      // ---- Refresh CURRENT device's JWT (SAME-SESSION-PRESERVATION) ----
      // If invoked from a signed-in session AND that session belongs to
      // the same user whose tokens we just bumped, renew its authTime so
      // the originating tab survives the bump. Auth.js v5 sets the fresh
      // Set-Cookie on this response automatically.
      //
      // If the current session belongs to a DIFFERENT user (e.g. someone
      // forwarded the link), skip the refresh — that other user shouldn't
      // get their cookie touched.
      //
      // If there's no current session (e.g. user signed out before
      // clicking the link), skip the refresh too — they'll just need to
      // re-sign-in normally.
      await maybeRefreshCurrentSession(token.userId);

      await auditLog({
        actionType: 'user.session.force_reauth.confirmed',
        targetType: 'user',
        targetId: token.userId,
        payload: {
          userId: token.userId,
          accountSecurityTokenId: token.id,
          redeemedIp,
          requestSource: token.requestSource,
        },
        auditReason: `User self-service force-reauth confirmed (userId=${token.userId}; tokenId=${token.id}; source=${token.requestSource})`,
      });

      Sentry.addBreadcrumb({
        category: 'user.session.force_reauth',
        level: 'info',
        message: `user.session.force_reauth.confirmed userId=${token.userId} tokenId=${token.id}`,
        data: {
          userId: token.userId,
          accountSecurityTokenId: token.id,
          requestSource: token.requestSource,
        },
      });

      logger.info('user.session.force_reauth.confirmed', {
        user_id: token.userId,
        account_security_token_id: token.id,
        request_source: token.requestSource,
      });

      revalidatePath(REVALIDATE_PATH);

      return {
        ok: true,
        kind: 'just_redeemed',
        userId: token.userId,
        redeemedAt: now.toISOString(),
      };
    }

    // outcome.kind === 'already_redeemed' — idempotent success path. The
    // session_version_bump already ran during the prior redeem. The
    // user's other sessions are already revoked. No re-bump.
    return {
      ok: true,
      kind: 'already_redeemed',
      userId: token.userId,
      previousRedeemedAt: outcome.previousRedeemedAt.toISOString(),
    };
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.session.force_reauth.confirm' },
    });
    return toActionError(err);
  }
}

/**
 * Best-effort session refresh. Skips when no current session OR when
 * the current session belongs to a different user. Failure here does
 * NOT fail the whole confirm action — the bump already succeeded;
 * worst-case the current device falls through to /auth/signin?reauth=required
 * on next nav (same UX as the admin-side S93 flow).
 */
async function maybeRefreshCurrentSession(subjectUserId: number): Promise<void> {
  try {
    await renewSessionAuthTime(subjectUserId);
  } catch (err) {
    // Refresh failure isn't fatal — log + continue. Worst case the
    // user's current tab gets redirected to /auth/signin on next nav.
    Sentry.captureException(err, {
      tags: { area: 'user.session.force_reauth.session_refresh_failed' },
      extra: { subjectUserId },
    });
  }
}

const toActionError = makeActionErrorMapper(
  [
    MissingForceReauthTokenError,
    ForceReauthTokenNotFoundError,
    ForceReauthTokenExpiredError,
    ForceReauthSessionBumpFailedError,
    ForceReauthConfirmPerIpRateLimitedError,
  ],
  {
    name: 'ForceReauthConfirmUnknownError',
    message:
      'Could not complete the security action. Try the link again, or request a fresh one from /account/security.',
  }
);
