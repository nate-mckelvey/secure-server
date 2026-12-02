/**
 * apps/web/app/admin/users/[userId]/toggle-daily-guidance-actions.ts
 *
 * S149 Path BZ — closes the carry-NEW-S148-admin-toggle-surface carry.
 * Admin-side Server Action to flip the `users.daily_guidance_enabled`
 * boolean for a single user. Per S87 reversible-pair codification: plain
 * confirm modal — NO type-to-confirm (toggle is symmetric + non-destructive).
 *
 * Audit payload defense-in-depth (S88): ONLY {targetUserId, fromValue,
 * toValue, actorUserId}. NEVER the user's email or any other field.
 */

'use server';

import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

import { requireFounder } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import { logger } from '@client/shared';
import { adminScopedQuery } from '@client/shared';
import { db, eq, users } from '@client/db';

export interface ToggleDailyGuidanceResult {
  ok: boolean;
  message?: string;
  fromValue?: boolean;
  toValue?: boolean;
}

function coerceTargetUserId(raw: unknown): number {
  if (typeof raw !== 'string') throw new Error('Invalid target user id.');
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw new Error('Invalid target user id.');
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) throw new Error('Invalid target user id.');
  return n;
}

export async function toggleDailyGuidanceAction(
  _prev: ToggleDailyGuidanceResult | null,
  formData: FormData
): Promise<ToggleDailyGuidanceResult> {
  try {
    const targetUserId = coerceTargetUserId(formData.get('targetUserId'));
    const founder = await requireFounder(`/admin/users/${targetUserId}`);

    // Load current value to compute the inverse.
    const rows = await adminScopedQuery('admin.users.toggle_daily_guidance.load', async () =>
      db
        .select({
          id: users.id,
          dailyGuidanceEnabled: users.dailyGuidanceEnabled,
        })
        .from(users)
        .where(eq(users.id, targetUserId))
        .limit(1)
    );
    const row = rows[0];
    if (!row) {
      return { ok: false, message: `User ${targetUserId} not found.` };
    }
    const fromValue = Boolean(row.dailyGuidanceEnabled);
    const toValue = !fromValue;

    await adminScopedQuery('admin.users.toggle_daily_guidance.update', async () =>
      db
        .update(users)
        .set({ dailyGuidanceEnabled: toValue, updatedAt: new Date() })
        .where(eq(users.id, targetUserId))
    );

    await auditLog({
      actionType: 'admin.users.toggle_daily_guidance.ok',
      actorUserId: founder.id,
      targetType: 'user',
      targetId: targetUserId,
      payload: { targetUserId, fromValue, toValue, actorUserId: founder.id },
      auditReason: `Admin (${founder.email}) toggled users.daily_guidance_enabled for user ${targetUserId}: ${fromValue} → ${toValue}`,
    });

    Sentry.addBreadcrumb({
      category: 'admin.users.toggle_daily_guidance',
      level: 'info',
      message: `admin.users.toggle_daily_guidance targetUserId=${targetUserId} ${fromValue}→${toValue}`,
      data: { targetUserId, actorUserId: founder.id, fromValue, toValue },
    });

    logger.info('admin.users.toggle_daily_guidance.ok', {
      target_user_id: targetUserId,
      actor_user_id: founder.id,
      from_value: fromValue,
      to_value: toValue,
    });

    revalidatePath(`/admin/users/${targetUserId}`);

    return { ok: true, fromValue, toValue };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'admin.users.toggle_daily_guidance' } });
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'unknown error',
    };
  }
}
