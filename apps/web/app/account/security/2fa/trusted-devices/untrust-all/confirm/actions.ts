/**
 * apps/web/app/account/security/2fa/trusted-devices/untrust-all/confirm/actions.ts
 *
 * S103 — confirm-phase Server Action for the untrust-all (panic) flow.
 * Hard-deletes ALL trusted-device rows for the user, bumps session_version_
 * bumped_at (force-reauth on other devices per S97 pattern), AND clears
 * the portal_trusted_device cookie on the confirming device. The current
 * session is preserved via renewSessionAuthTime (S97 SAME-SESSION-PRESERVATION
 * codification).
 */

'use server';

import { cookies, headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

import { auditLog } from '@/lib/audit-log';
import { renewSessionAuthTime } from '@/lib/session-updates';
import {
  TRUSTED_DEVICE_AUDIT_ACTIONS,
  TRUSTED_DEVICE_COOKIE_NAME,
  adminScopedQuery,
  hashAccountSecurityToken,
  logger,
  truncateClientIp,
} from '@client/shared';
import {
  db,
  deleteAllTrustedDevicesByUserId,
  eq,
  redeemAccountSecurityTokenByHash,
  users,
} from '@client/db';

import {
  TrustedDeviceConfirmTokenExpiredError,
  TrustedDeviceConfirmTokenNotFoundError,
  TrustedDeviceMissingConfirmTokenError,
  TrustedDevicePersistFailedError,
  type SerializedConfirmDisableTrustedDeviceResult,
} from '../../_lib/action-types';
import { makeActionErrorMapper } from '@/lib/action-errors';

const REVALIDATE_PATH = '/account/security';

export async function confirmDisableAllTrustedDevicesAction(
  _prev: SerializedConfirmDisableTrustedDeviceResult | undefined,
  formData: FormData
): Promise<SerializedConfirmDisableTrustedDeviceResult> {
  try {
    const tokenRaw = formData.get('token');
    if (typeof tokenRaw !== 'string' || tokenRaw.trim().length === 0) {
      throw new TrustedDeviceMissingConfirmTokenError();
    }
    const plaintext = tokenRaw.trim();
    const hash = hashAccountSecurityToken(plaintext);

    const headerList = await headers();
    const xff = headerList.get('x-forwarded-for');
    const redeemedIp = truncateClientIp(xff);

    const now = new Date();
    const outcome = await redeemAccountSecurityTokenByHash({
      hash,
      redeemedAt: now,
      redeemedIp,
    });

    if (outcome.kind === 'not_found') throw new TrustedDeviceConfirmTokenNotFoundError();
    if (outcome.kind === 'expired')
      throw new TrustedDeviceConfirmTokenExpiredError(outcome.token.expiresAt);

    const token = outcome.token;
    if (token.kind !== 'trusted_device_untrust_all') {
      throw new TrustedDeviceConfirmTokenNotFoundError();
    }

    if (outcome.kind === 'already_redeemed') {
      return { ok: true, kind: 'untrust_already_confirmed' };
    }

    const deleteOutcome = await deleteAllTrustedDevicesByUserId(token.userId);
    if (!deleteOutcome.ok) {
      throw new TrustedDevicePersistFailedError(
        deleteOutcome.error instanceof Error ? deleteOutcome.error.message : undefined
      );
    }

    // Bump session_version_bumped_at — invalidates JWTs on OTHER devices
    // (current device gets refreshed via renewSessionAuthTime below).
    await adminScopedQuery('user.trusted_device.untrust_all.update_users', async () =>
      db
        .update(users)
        .set({ sessionVersionBumpedAt: now, updatedAt: now })
        .where(eq(users.id, token.userId))
    );

    // SAME-SESSION-PRESERVATION (S97 codification) — refresh JWT on the
    // confirming device IF it belongs to the same user.
    await maybeRefreshCurrentSession(token.userId);

    // Clear the trust cookie on the confirming device.
    const jar = await cookies();
    jar.set(TRUSTED_DEVICE_COOKIE_NAME, '', {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 0,
    });

    await auditLog({
      actionType: TRUSTED_DEVICE_AUDIT_ACTIONS.untrust_all_completed,
      targetType: 'user',
      targetId: token.userId,
      payload: {
        userId: token.userId,
        accountSecurityTokenId: token.id,
        redeemedIp,
        removedCount: deleteOutcome.deletedRows,
      },
      auditReason: `User ${token.userId} untrusted ALL trusted devices via email-confirm (tokenId=${token.id}; removed=${deleteOutcome.deletedRows})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.trusted_device',
      level: 'info',
      message: `user.trusted_device.untrust_all_completed userId=${token.userId} removed=${deleteOutcome.deletedRows}`,
    });

    logger.info('user.trusted_device.untrust_all_completed', {
      user_id: token.userId,
      account_security_token_id: token.id,
      removed_count: deleteOutcome.deletedRows,
    });

    revalidatePath(REVALIDATE_PATH);
    return {
      ok: true,
      kind: 'untrust_confirmed',
      removedCount: deleteOutcome.deletedRows,
    };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.trusted_device.untrust_all_confirm' } });
    return toError(err);
  }
}

async function maybeRefreshCurrentSession(subjectUserId: number): Promise<void> {
  try {
    await renewSessionAuthTime(subjectUserId);
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'user.trusted_device.untrust_all.session_refresh_failed' },
      extra: { subjectUserId },
    });
  }
}

const toError = makeActionErrorMapper(
  [
    TrustedDeviceMissingConfirmTokenError,
    TrustedDeviceConfirmTokenNotFoundError,
    TrustedDeviceConfirmTokenExpiredError,
    TrustedDevicePersistFailedError,
  ],
  {
    name: 'TrustedDeviceUntrustAllConfirmUnknownError',
    message: 'Could not complete the untrust-all action. Please try the link again.',
  }
);
