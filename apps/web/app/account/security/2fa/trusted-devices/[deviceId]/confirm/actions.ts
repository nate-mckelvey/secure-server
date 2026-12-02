/**
 * apps/web/app/account/security/2fa/trusted-devices/[deviceId]/confirm/actions.ts
 *
 * S103 — confirm-phase Server Action for the per-device untrust flow.
 * Canonical S95 GET-confirm + POST-redeem pattern at N=4. Closes
 * carry-92 PERMANENTLY (in tandem with the request action + middleware
 * bypass).
 *
 * Flow:
 *   1. Read + hash the token plaintext.
 *   2. Atomic redeem of the account_security_tokens row
 *      (kind='trusted_device_untrust').
 *   3. Soft-delete the trusted-device row (user-scope check).
 *   4. Audit + Sentry + logger.
 *   5. revalidatePath('/account/security').
 */

'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

import { auditLog } from '@/lib/audit-log';
import {
  TRUSTED_DEVICE_AUDIT_ACTIONS,
  hashAccountSecurityToken,
  logger,
  truncateClientIp,
} from '@client/shared';
import {
  countActiveTrustedDevicesByUserId,
  redeemAccountSecurityTokenByHash,
  softDeleteTrustedDeviceById,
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

export async function confirmDisableTrustedDeviceAction(
  _prev: SerializedConfirmDisableTrustedDeviceResult | undefined,
  formData: FormData
): Promise<SerializedConfirmDisableTrustedDeviceResult> {
  try {
    const tokenRaw = formData.get('token');
    const deviceIdRaw = formData.get('device_id');
    if (typeof tokenRaw !== 'string' || tokenRaw.trim().length === 0) {
      throw new TrustedDeviceMissingConfirmTokenError();
    }
    const deviceId = typeof deviceIdRaw === 'string' ? Number(deviceIdRaw) : NaN;
    if (!Number.isFinite(deviceId) || deviceId <= 0) {
      throw new TrustedDeviceConfirmTokenNotFoundError();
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
    if (token.kind !== 'trusted_device_untrust') {
      throw new TrustedDeviceConfirmTokenNotFoundError();
    }

    if (outcome.kind === 'already_redeemed') {
      return { ok: true, kind: 'untrust_already_confirmed' };
    }

    const deleteOutcome = await softDeleteTrustedDeviceById({
      id: deviceId,
      userId: token.userId,
      disabledAt: now,
    });
    if (!deleteOutcome.ok) {
      throw new TrustedDevicePersistFailedError(
        deleteOutcome.error instanceof Error ? deleteOutcome.error.message : undefined
      );
    }

    const remainingCount = await countActiveTrustedDevicesByUserId(token.userId);

    await auditLog({
      actionType: TRUSTED_DEVICE_AUDIT_ACTIONS.untrusted,
      targetType: 'user',
      targetId: token.userId,
      payload: {
        userId: token.userId,
        deviceId,
        accountSecurityTokenId: token.id,
        redeemedIp,
        disabledRows: deleteOutcome.disabledRows,
        remainingCount,
      },
      auditReason: `User ${token.userId} untrusted device ${deviceId} via email-confirm (tokenId=${token.id}; remaining=${remainingCount})`,
    });

    Sentry.addBreadcrumb({
      category: 'user.trusted_device',
      level: 'info',
      message: `user.trusted_device.untrusted userId=${token.userId} deviceId=${deviceId} remaining=${remainingCount}`,
    });

    logger.info('user.trusted_device.untrusted', {
      user_id: token.userId,
      device_id: deviceId,
      account_security_token_id: token.id,
      remaining_count: remainingCount,
    });

    revalidatePath(REVALIDATE_PATH);
    return { ok: true, kind: 'untrust_confirmed', remainingCount };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'user.trusted_device.untrust_confirm' } });
    return toError(err);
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
    name: 'TrustedDeviceUntrustConfirmUnknownError',
    message: 'Could not complete the trusted-device untrust. Please try the link again.',
  }
);
