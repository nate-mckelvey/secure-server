/**
 * apps/web/app/admin/users/user-management-actions.ts
 *
 * Server Actions for admin user creation + user-type assignment. Kept in a
 * dedicated file (actions.ts carries the lifecycle/2FA/password actions).
 *
 * - createUserAction: founders create portal users directly (name, email,
 *   access role, optional user type). The role comes from the closed
 *   ASSIGNABLE_USER_ROLES set (client_user | operator | builder | admin,
 *   defaulting to 'client_user'), so any of them can be provisioned in ONE
 *   step and 'founder' can never be created here. The row is created with NO
 *   password — first sign-in per the chassis bootstrap paths: Google OAuth
 *   (adapter links by email) or an admin-set password via the existing
 *   "Set password" action (CREDENTIALS_LOGIN_ENABLED=1).
 * - assignUserTypeAction: set/clear a user's business type. The type drives
 *   which orchestrator the user's /chat talks to (see
 *   packages/db/src/schema/user_types.ts). Assigning requires the type to
 *   be ACTIVE; clearing is always allowed.
 *
 * - setUserRoleAction: founder-only — set a non-founder user's role to any
 *   ASSIGNABLE_USER_ROLES value (member, builder, admin). Never
 *   grants/revokes 'founder'.
 *
 * Audit log:
 *   - admin.user.created        (target user; payload {email, name, userTypeId, role})
 *   - admin.user.type_assigned  (target user; payload {from, to, typeKey})
 *   - admin.user.role_assigned  (target user; payload {from, to})
 */

'use server';

import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

import { requireFounder } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import { logger, adminScopedQuery } from '@client/shared';
import { db, users, userTypes, eq, and, ne } from '@client/db';

import {
  InvalidEmailError,
  DuplicateEmailError,
  InvalidNameError,
  InvalidRoleAssignmentError,
  TargetUserNotFoundError,
  UnknownUserTypeError,
  ASSIGNABLE_USER_ROLES,
  type AssignableUserRole,
  type UserManagementActionResult,
} from './_lib/user-management-action-types';
import { makeActionErrorMapper, RAW_INTERNAL_ERROR } from '@/lib/action-errors';

const REVALIDATE_LIST = '/admin/users';
// Pragmatic email shape check — the real validation is the UNIQUE column +
// the sign-in paths; this only rejects obvious garbage early.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function coerceEmail(raw: unknown): string {
  if (typeof raw !== 'string') throw new InvalidEmailError(raw);
  const email = raw.trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 255) throw new InvalidEmailError(raw);
  return email;
}

function coerceName(raw: unknown): string {
  if (typeof raw !== 'string') throw new InvalidNameError('empty');
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new InvalidNameError('empty');
  if (trimmed.length > 200) throw new InvalidNameError('too_long');
  return trimmed;
}

/** '' → null (no type). */
function coerceOptionalTypeId(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && raw.trim().length === 0) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    throw new UnknownUserTypeError(Number.isFinite(n) ? n : 0);
  }
  return n;
}

function coerceUserId(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    throw new TargetUserNotFoundError(0);
  }
  return n;
}

async function requireActiveType(userTypeId: number): Promise<{ id: number; typeKey: string }> {
  const rows = await adminScopedQuery('admin.user_mgmt.load_type', async () =>
    db
      .select({ id: userTypes.id, typeKey: userTypes.typeKey, active: userTypes.active })
      .from(userTypes)
      .where(eq(userTypes.id, userTypeId))
      .limit(1)
  );
  const row = rows[0];
  if (!row || !row.active) throw new UnknownUserTypeError(userTypeId);
  return { id: row.id, typeKey: row.typeKey };
}

function coerceAssignableRole(raw: unknown): AssignableUserRole {
  if (typeof raw !== 'string' || !ASSIGNABLE_USER_ROLES.includes(raw as AssignableUserRole)) {
    throw new InvalidRoleAssignmentError('unknown_role');
  }
  return raw as AssignableUserRole;
}

const toActionError = makeActionErrorMapper(
  [
    InvalidEmailError,
    DuplicateEmailError,
    InvalidNameError,
    InvalidRoleAssignmentError,
    TargetUserNotFoundError,
    UnknownUserTypeError,
  ],
  RAW_INTERNAL_ERROR
);

// ---------------------------------------------------------------------------
// createUserAction
// ---------------------------------------------------------------------------

export async function createUserAction(formData: FormData): Promise<UserManagementActionResult> {
  try {
    const founder = await requireFounder('/admin/users');
    const email = coerceEmail(formData.get('email'));
    const name = coerceName(formData.get('name'));
    const userTypeId = coerceOptionalTypeId(formData.get('userTypeId'));
    // Omitted (or absent from an older form post) ⇒ the safe default. Only
    // ASSIGNABLE_USER_ROLES are accepted, so 'founder' can never be created
    // here — same closed set the post-creation toggle enforces.
    const roleRaw = formData.get('role');
    const role = roleRaw === null || roleRaw === '' ? 'client_user' : coerceAssignableRole(roleRaw);

    if (userTypeId !== null) await requireActiveType(userTypeId);

    const existing = await adminScopedQuery('admin.user_mgmt.create.check_email', async () =>
      db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
    );
    if (existing[0]) throw new DuplicateEmailError(email);

    await adminScopedQuery('admin.user_mgmt.create.insert', async () =>
      db.insert(users).values({
        email,
        name,
        role,
        userTypeId,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    );
    const inserted = await adminScopedQuery('admin.user_mgmt.create.read_back', async () =>
      db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
    );
    const userId = Number(inserted[0]!.id);

    await auditLog({
      actionType: 'admin.user.created',
      actorUserId: founder.id,
      targetType: 'user',
      targetId: userId,
      payload: { email, name, userTypeId, role },
      auditReason: `Admin (${founder.email}) created user ${email} (${userId}) with role ${role}`,
    });
    logger.info('admin.user.created.ok', {
      userId,
      actorUserId: founder.id,
      userTypeId,
      role,
    });

    revalidatePath(REVALIDATE_LIST);
    return { ok: true, kind: 'user_created', userId, email, userTypeId, role };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'admin.user.created' } });
    return toActionError(err);
  }
}

// ---------------------------------------------------------------------------
// assignUserTypeAction
// ---------------------------------------------------------------------------

export async function assignUserTypeAction(
  formData: FormData
): Promise<UserManagementActionResult> {
  try {
    const founder = await requireFounder('/admin/users');
    const userId = coerceUserId(formData.get('userId'));
    const userTypeId = coerceOptionalTypeId(formData.get('userTypeId'));

    const rows = await adminScopedQuery('admin.user_mgmt.assign_type.load_user', async () =>
      db
        .select({ id: users.id, email: users.email, userTypeId: users.userTypeId })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1)
    );
    const target = rows[0];
    if (!target) throw new TargetUserNotFoundError(userId);

    const typeKey = userTypeId !== null ? (await requireActiveType(userTypeId)).typeKey : null;

    await adminScopedQuery('admin.user_mgmt.assign_type.write', async () =>
      db.update(users).set({ userTypeId, updatedAt: new Date() }).where(eq(users.id, userId))
    );

    await auditLog({
      actionType: 'admin.user.type_assigned',
      actorUserId: founder.id,
      targetType: 'user',
      targetId: userId,
      payload: { from: target.userTypeId ?? null, to: userTypeId, typeKey },
      auditReason: `Admin (${founder.email}) set user ${target.email} (${userId}) type to ${typeKey ?? 'none'}`,
    });
    logger.info('admin.user.type_assigned.ok', {
      userId,
      actorUserId: founder.id,
      from: target.userTypeId ?? null,
      to: userTypeId,
    });

    revalidatePath(REVALIDATE_LIST);
    revalidatePath(`/admin/users/${userId}`);
    return { ok: true, kind: 'type_assigned', userId, userTypeId };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'admin.user.type_assigned' } });
    return toActionError(err);
  }
}

// ---------------------------------------------------------------------------
// setUserRoleAction
// ---------------------------------------------------------------------------

/**
 * Founder-only: set a user's role to an ASSIGNABLE_USER_ROLES value
 * (member, builder, admin — see lib/access-model.ts). Guard rails:
 *   - target role must be in ASSIGNABLE_USER_ROLES — 'founder' can NEVER
 *     be granted or revoked here;
 *   - a founder row can never be modified (role !== 'founder' precondition
 *     in the guarded UPDATE, mirroring the S89 founder-protection rule);
 *   - self-change is rejected (a founder demoting themself would lock the
 *     only admin out).
 *
 * Audit: admin.user.role_assigned (target user; payload {from, to}).
 */
export async function setUserRoleAction(formData: FormData): Promise<UserManagementActionResult> {
  try {
    const founder = await requireFounder('/admin/users');
    const userId = coerceUserId(formData.get('userId'));
    const role = coerceAssignableRole(formData.get('role'));

    if (userId === founder.id) throw new InvalidRoleAssignmentError('self_change');

    const rows = await adminScopedQuery('admin.user_mgmt.assign_role.load_user', async () =>
      db
        .select({ id: users.id, email: users.email, role: users.role })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1)
    );
    const target = rows[0];
    if (!target) throw new TargetUserNotFoundError(userId);
    if (target.role === 'founder') throw new InvalidRoleAssignmentError('target_is_founder');

    // Guarded UPDATE re-asserts the not-founder precondition at write time
    // so a concurrent promotion can't be clobbered (defense in depth; the
    // app-level check above is the primary gate).
    await adminScopedQuery('admin.user_mgmt.assign_role.write', async () =>
      db
        .update(users)
        .set({ role, updatedAt: new Date() })
        .where(and(eq(users.id, userId), ne(users.role, 'founder')))
    );

    await auditLog({
      actionType: 'admin.user.role_assigned',
      actorUserId: founder.id,
      targetType: 'user',
      targetId: userId,
      payload: { from: target.role, to: role },
      auditReason: `Admin (${founder.email}) set user ${target.email} (${userId}) role to ${role}`,
    });
    logger.info('admin.user.role_assigned.ok', {
      userId,
      actorUserId: founder.id,
      from: target.role,
      to: role,
    });

    revalidatePath(REVALIDATE_LIST);
    revalidatePath(`/admin/users/${userId}`);
    return { ok: true, kind: 'role_assigned', userId, role };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'admin.user.role_assigned' } });
    return toActionError(err);
  }
}
