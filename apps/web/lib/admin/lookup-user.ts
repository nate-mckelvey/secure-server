/**
 * apps/web/lib/admin/lookup-user.ts
 *
 * DB-bound `users` row lookup helper for the admin auth surface (Path V).
 * Lives in its own module so unit tests of `requireFounder` can replace it
 * via `vi.mock('@/lib/admin/lookup-user')` without having to mock the wider
 * @client/db / @client/shared boundaries.
 *
 * Wrapped in `adminScopedQuery` because the `users` table is `[US]` user-scoped
 * (default eslint require-tenant-scope rule) and a cross-user lookup by id is
 * an admin-context operation.
 */

import { db, users, userTypes, eq, type UserRole } from '@client/db';
import { adminScopedQuery } from '@client/shared';

const TENANT_SENTINEL = 0;

export interface UserLookupResult {
  id: number;
  email: string;
  name: string | null;
  role: UserRole;
  deletedAt: Date | null;
  /**
   * S93 — admin-initiated force-reauthentication marker. NULL = never
   * force-reauth'd. Non-NULL = timestamp of the most recent admin force-
   * reauth event. Auth helpers compare this against the session's authTime
   * and redirect to /auth/signin?reauth=required when bumped_at > authTime.
   */
  sessionVersionBumpedAt: Date | null;
  /**
   * The user's department — their user type's key — when that type is
   * ACTIVE; null when untyped or the type is inactive (lib/access-model.ts
   * fails closed on null).
   */
  departmentKey: string | null;
}

export async function lookupUserById(userId: number): Promise<UserLookupResult | null> {
  const rows = await adminScopedQuery(
    {
      reason: 'admin.require_founder.role_lookup',
      tenant_id: TENANT_SENTINEL,
    },
    async () =>
      db
        .select({
          id: users.id,
          email: users.email,
          name: users.name,
          role: users.role,
          deletedAt: users.deletedAt,
          sessionVersionBumpedAt: users.sessionVersionBumpedAt,
          typeKey: userTypes.typeKey,
          typeActive: userTypes.active,
        })
        .from(users)
        .leftJoin(userTypes, eq(users.userTypeId, userTypes.id))
        .where(eq(users.id, userId))
        .limit(1)
  );

  const row = rows[0];
  if (!row) return null;
  return {
    id: Number(row.id),
    email: row.email,
    name: row.name,
    role: row.role,
    deletedAt: row.deletedAt,
    sessionVersionBumpedAt: row.sessionVersionBumpedAt,
    departmentKey: row.typeKey && row.typeActive ? row.typeKey : null,
  };
}
