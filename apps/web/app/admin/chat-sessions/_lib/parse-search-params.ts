/**
 * apps/web/app/admin/chat-sessions/_lib/parse-search-params.ts
 *
 * S84 — extracted per S82 convention. The page + the sibling /api route
 * handler both import `parseSearchParams` from here.
 */

import { pickString, parseDateInput } from '@/lib/admin/_lib/search-param-helpers';
import {
  resolveAdminPeriod,
  ADMIN_PERIOD_PRESETS,
  CHAT_SESSIONS_PAGE_SIZE_DEFAULT,
  CHAT_SESSIONS_PAGE_SIZE_MAX,
  CHAT_SESSION_STATUSES,
  type AdminPeriodPreset,
  type ChatSessionsOverviewFilters,
} from '@/lib/admin/load-chat-sessions-overview';
import type { ChatSessionStatus } from '@client/db';

export function parseSearchParams(
  sp: Record<string, string | string[] | undefined>
): ChatSessionsOverviewFilters {
  const presetRaw = pickString(sp.period);
  const preset: AdminPeriodPreset = ADMIN_PERIOD_PRESETS.includes(presetRaw as AdminPeriodPreset)
    ? (presetRaw as AdminPeriodPreset)
    : 'trailing_30d';

  const customFrom = parseDateInput(pickString(sp.from));
  const customTo = parseDateInput(pickString(sp.to), { endOfDay: true });
  const period = resolveAdminPeriod(preset, customFrom, customTo);

  const statusRaw = pickString(sp.status);
  const status = CHAT_SESSION_STATUSES.includes(statusRaw as ChatSessionStatus)
    ? (statusRaw as ChatSessionStatus)
    : undefined;

  const clientIdRaw = pickString(sp.clientId);
  const clientId = clientIdRaw && /^\d+$/.test(clientIdRaw) ? Number(clientIdRaw) : undefined;

  const nameLikeRaw = pickString(sp.nameLike);
  const nameLike =
    nameLikeRaw && nameLikeRaw.trim().length > 0 ? nameLikeRaw.trim().slice(0, 100) : undefined;

  const pageRaw = pickString(sp.page);
  const pageSizeRaw = pickString(sp.pageSize);

  return {
    period,
    status,
    clientId,
    nameLike,
    page: pageRaw && /^\d+$/.test(pageRaw) ? Math.max(1, Number(pageRaw)) : 1,
    pageSize:
      pageSizeRaw && /^\d+$/.test(pageSizeRaw)
        ? Math.min(CHAT_SESSIONS_PAGE_SIZE_MAX, Math.max(1, Number(pageSizeRaw)))
        : CHAT_SESSIONS_PAGE_SIZE_DEFAULT,
  };
}
