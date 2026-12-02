/**
 * apps/web/app/admin/users/_lib/user-management-action-types.ts
 *
 * Error classes + result types for the create-user + type-assignment
 * Server Actions (user-management-actions.ts). Separate non-'use server'
 * file per the Next.js compile constraint (mirrors ./action-types.ts).
 */

export class InvalidEmailError extends Error {
  constructor(public readonly rawValue: unknown) {
    super(`A valid email address is required (got ${String(rawValue)})`);
    this.name = 'InvalidEmailError';
  }
}

export class DuplicateEmailError extends Error {
  constructor(public readonly email: string) {
    super(`A user with email ${email} already exists`);
    this.name = 'DuplicateEmailError';
  }
}

export class InvalidNameError extends Error {
  constructor(public readonly reason: 'empty' | 'too_long') {
    super(reason === 'empty' ? 'Name is required' : 'Name exceeds 200 chars');
    this.name = 'InvalidNameError';
  }
}

export class TargetUserNotFoundError extends Error {
  constructor(public readonly userId: number) {
    super(`user ${userId} not found`);
    this.name = 'TargetUserNotFoundError';
  }
}

export class UnknownUserTypeError extends Error {
  constructor(public readonly userTypeId: number) {
    super(`user_type ${userTypeId} not found or inactive`);
    this.name = 'UnknownUserTypeError';
  }
}

export class InvalidRoleAssignmentError extends Error {
  constructor(public readonly reason: 'unknown_role' | 'target_is_founder' | 'self_change') {
    super(
      reason === 'unknown_role'
        ? 'Role must be one of: ' + ASSIGNABLE_USER_ROLES.join(', ')
        : reason === 'target_is_founder'
          ? 'Founder roles cannot be changed from this surface'
          : 'You cannot change your own role'
    );
    this.name = 'InvalidRoleAssignmentError';
  }
}

export interface CreateUserOkResult {
  ok: true;
  kind: 'user_created';
  userId: number;
  email: string;
  userTypeId: number | null;
  role: AssignableUserRole;
}

export interface AssignTypeOkResult {
  ok: true;
  kind: 'type_assigned';
  userId: number;
  userTypeId: number | null;
}

/**
 * Roles a founder may set from /admin/users. Deliberately EXCLUDES
 * 'founder' (and the inherited staff roles): promoting to founder is
 * a deliberate out-of-band DB operation, never one click on an admin form.
 *
 * client_user and operator are both members — they see only the workflows
 * tagged with their department (user type). admin and builder see every
 * workflow plus the data streams (lib/access-model.ts).
 */
export const ASSIGNABLE_USER_ROLES = ['client_user', 'operator', 'builder', 'admin'] as const;
export type AssignableUserRole = (typeof ASSIGNABLE_USER_ROLES)[number];

/** Option labels for the role pickers. */
export const ASSIGNABLE_ROLE_LABELS: Readonly<Record<AssignableUserRole, string>> = {
  client_user: 'Member (department workflows only)',
  operator: 'Member — operator (department workflows only)',
  builder: 'Builder (all workflows + data streams)',
  admin: 'Admin (all workflows + data streams)',
};

export interface AssignRoleOkResult {
  ok: true;
  kind: 'role_assigned';
  userId: number;
  role: AssignableUserRole;
}

export type UserManagementActionResult =
  | CreateUserOkResult
  | AssignTypeOkResult
  | AssignRoleOkResult
  | { ok: false; name: string; message: string };
