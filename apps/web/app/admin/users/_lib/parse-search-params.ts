/**
 * apps/web/app/admin/users/_lib/parse-search-params.ts
 *
 * S84 — extracted per S82 convention. The page + the sibling /api route
 * handler both import `parseSearchParams` from here.
 */

import { pickString, parseDateInput } from '@/lib/admin/_lib/search-param-helpers';
import {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  USERS_PAGE_SIZE_DEFAULT,
  USERS_PAGE_SIZE_MAX,
  USER_ROLES,
  type AdminPeriodPreset,
  type UsersOverviewFilters,
} from '@/lib/admin/load-users-overview';
import type { UserRole } from '@client/db';

export function parseSearchParams(
  sp: Record<string, string | string[] | undefined>
): UsersOverviewFilters {
  const presetRaw = pickString(sp.period);
  const preset: AdminPeriodPreset = ADMIN_PERIOD_PRESETS.includes(presetRaw as AdminPeriodPreset)
    ? (presetRaw as AdminPeriodPreset)
    : 'trailing_30d';

  const customFrom = parseDateInput(pickString(sp.from));
  const customTo = parseDateInput(pickString(sp.to), { endOfDay: true });
  const period = resolveAdminPeriod(preset, customFrom, customTo);

  const roleRaw = pickString(sp.role);
  const role = USER_ROLES.includes(roleRaw as UserRole) ? (roleRaw as UserRole) : undefined;

  const emailLikeRaw = pickString(sp.emailLike);
  const emailLike =
    emailLikeRaw && emailLikeRaw.trim().length > 0 ? emailLikeRaw.trim().slice(0, 100) : undefined;

  const showDeletedRaw = pickString(sp.showDeleted);
  const showDeleted = showDeletedRaw === '1' || showDeletedRaw === 'true' ? true : undefined;

  const pageRaw = pickString(sp.page);
  const pageSizeRaw = pickString(sp.pageSize);

  return {
    period,
    role,
    emailLike,
    showDeleted,
    page: pageRaw && /^\d+$/.test(pageRaw) ? Math.max(1, Number(pageRaw)) : 1,
    pageSize:
      pageSizeRaw && /^\d+$/.test(pageSizeRaw)
        ? Math.min(USERS_PAGE_SIZE_MAX, Math.max(1, Number(pageSizeRaw)))
        : USERS_PAGE_SIZE_DEFAULT,
  };
}
