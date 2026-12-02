/**
 * apps/web/app/account/security/2fa/regenerate-codes/confirm/actions.ts
 *
 * S98 — confirm-phase Server Action for the regenerate-recovery-codes
 * flow. Atomic-redeems the token (kind must be 'two_factor_regenerate_codes'),
 * DELETEs unused codes, INSERTs a fresh batch of 10, returns plaintext
 * for the show-once modal.
 *
 * Requires the token owner's own 2FA-verified session as well as the
 * emailed token, so mailbox access alone cannot mint recovery codes.
 *
 * Does NOT bump session_version_bumped_at — the user keeps their current
 * session AND their existing 2FA enrollment; only the recovery codes
 * rotate.
 */

'use server';

import { headers } from 'next/headers';
import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

import { currentVerifiedUserId } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import { checkPerIpRateLimit } from '@/lib/rate-limit/per-ip';
import {
  TWO_FACTOR_AUDIT_ACTIONS,
  generateRecoveryCodes,
  hashAccountSecurityToken,
  hashRecoveryCode,
  logger,
  normalizeRecoveryCode,
  truncateClientIp,
} from '@client/shared';
import {
  deleteUnusedRecoveryCodesByUserId,
  insertRecoveryCodeBatch,
  redeemAccountSecurityTokenByHash,
} from '@client/db';

import {
  TwoFactorConfirmTokenExpiredError,
  TwoFactorConfirmTokenNotFoundError,
  TwoFactorMissingConfirmTokenError,
  TwoFactorRegeneratePerIpRateLimitedError,
  type SerializedRegenerateRecoveryCodesConfirmResult,
} from '../../_lib/action-types';
import { makeActionErrorMapper } from '@/lib/action-errors';

const REVALIDATE_PATH = '/account/security';

export async function confirmRegenerateRecoveryCodesAction(
  _prev: SerializedRegenerateRecoveryCodesConfirmResult | undefined,
  formData: FormData
): Promise<SerializedRegenerateRecoveryCodesConfirmResult> {
  try {
    const tokenRaw = formData.get('token');
    if (typeof tokenRaw !== 'string' || tokenRaw.trim().length === 0) {
      throw new TwoFactorMissingConfirmTokenError();
    }
    const plaintext = tokenRaw.trim();
    const hash = hashAccountSecurityToken(plaintext);

    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const redeemedIp = truncateClientIp(xff);

    // S99 — per-IP rate-limit outer ring. Fail-open on Redis-dormant per
    // S97 codification.
    const ipRateOutcome = await checkPerIpRateLimit({
      surface: 'totp_regenerate_confirm',
      xForwardedFor: xff,
    });
    if (!ipRateOutcome.ok && ipRateOutcome.kind === 'limited') {
      Sentry.addBreadcrumb({
        category: 'rate_limit',
        level: 'warning',
        message: `per_ip_totp_regenerate_confirm.limited retryAfter=${ipRateOutcome.retryAfterSeconds}`,
        data: { truncatedIp: redeemedIp, retryAfterSeconds: ipRateOutcome.retryAfterSeconds },
      });
      throw new TwoFactorRegeneratePerIpRateLimitedError(ipRateOutcome.retryAfterSeconds);
    }

    const now = new Date();
    // Weakening 2FA from an emailed link also needs the owner's own fully
    // verified session: possession of the mailbox alone must not be enough.
    const sessionUserId = await currentVerifiedUserId();
    if (sessionUserId === null) throw new TwoFactorConfirmTokenNotFoundError();

    const outcome = await redeemAccountSecurityTokenByHash({
      hash,
      redeemedAt: now,
      redeemedIp,
    });

    if (outcome.kind === 'not_found') throw new TwoFactorConfirmTokenNotFoundError();
    if (outcome.kind === 'expired')
      throw new TwoFactorConfirmTokenExpiredError(outcome.token.expiresAt);

    const token = outcome.token;
    if (token.kind !== 'two_factor_regenerate_codes') {
      throw new TwoFactorConfirmTokenNotFoundError();
    }
    if (token.userId !== sessionUserId) throw new TwoFactorConfirmTokenNotFoundError();

    if (outcome.kind === 'ok') {
      // 1. Delete unused codes (used codes retained for audit).
      const deleteOutcome = await deleteUnusedRecoveryCodesByUserId(token.userId);
      if (!deleteOutcome.ok) {
        throw new Error(
          deleteOutcome.error instanceof Error ? deleteOutcome.error.message : 'delete failed'
        );
      }

      // 2. Generate fresh 10-code batch + hash + INSERT.
      const recoveryCodes = generateRecoveryCodes();
      const batchId = randomUUID();
      const entries = recoveryCodes.map((displayed) => {
        const normalized = normalizeRecoveryCode(displayed);
        if (!normalized) {
          throw new Error('generator produced non-normalizable code');
        }
        return { codeHash: hashRecoveryCode(normalized) };
      });

      const insertOutcome = await insertRecoveryCodeBatch({
        userId: token.userId,
        generationBatchId: batchId,
        issuedAt: now,
        entries,
      });
      if (!insertOutcome.ok) {
        throw new Error(
          insertOutcome.error instanceof Error ? insertOutcome.error.message : 'insert batch failed'
        );
      }

      await auditLog({
        actionType: TWO_FACTOR_AUDIT_ACTIONS.recovery_codes_regenerated,
        targetType: 'user',
        targetId: token.userId,
        payload: {
          userId: token.userId,
          accountSecurityTokenId: token.id,
          deletedUnusedCount: deleteOutcome.deletedRows,
          newBatchId: batchId,
          newCodesCount: recoveryCodes.length,
          redeemedIp,
        },
        auditReason: `User ${token.userId} regenerated 2FA recovery codes (tokenId=${token.id}; deleted=${deleteOutcome.deletedRows}; new=10)`,
      });

      Sentry.addBreadcrumb({
        category: 'user.two_factor',
        level: 'info',
        message: `user.two_factor.recovery_codes_regenerated userId=${token.userId}`,
        data: { userId: token.userId, deleted: deleteOutcome.deletedRows, newBatchId: batchId },
      });

      logger.info('user.two_factor.recovery_codes_regenerated', {
        user_id: token.userId,
        account_security_token_id: token.id,
        deleted_unused_count: deleteOutcome.deletedRows,
        new_batch_id: batchId,
      });

      revalidatePath(REVALIDATE_PATH);
      return { ok: true, kind: 'regenerate_confirmed', recoveryCodes };
    }

    // already_redeemed — idempotent; the codes are not returned again.
    return { ok: true, kind: 'regenerate_already_confirmed' };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.two_factor.regenerate_confirm' } });
    return toError(err);
  }
}

const toError = makeActionErrorMapper(
  [
    TwoFactorMissingConfirmTokenError,
    TwoFactorConfirmTokenNotFoundError,
    TwoFactorConfirmTokenExpiredError,
    TwoFactorRegeneratePerIpRateLimitedError,
  ],
  {
    name: 'TwoFactorRegenerateConfirmUnknownError',
    message: 'Could not complete the regenerate-codes action. Please try the link again.',
  }
);
