/**
 * apps/web/lib/access-model.ts
 *
 * Who may see which /admin surface. Pure — no DB, no Next — so every rule
 * is unit-tested directly; the request-time gates in lib/auth-helpers.ts
 * resolve the user and then ask these predicates.
 *
 * Three kinds of surface:
 *
 *   - WORKFLOWS. Each is tagged with the departments
 *     that run it. founder / admin / builder see every workflow; everyone
 *     else (members: client_user and the other team roles) sees only the
 *     workflows tagged with THEIR department. A member with no department,
 *     or an inactive one, sees none.
 *
 *     A workflow with a git package (@client/workflows) is further gated by
 *     its SIGNED-OFF live stage (workflow_releases, Phase D3): department
 *     members see it only once it is live at 'production'; its manifest's
 *     processOwner (the named validator) sees it from 'validation'. Until a
 *     release is signed off, only founder / admin / builder see it.
 *     Workflows without a package keep the plain department rule.
 *   - DATA STREAMS (integrations, feeds, crons, agent runs, queues,
 *     health). founder / admin / builder only.
 *   - /admin/approvals: founders, plus admins and workflow process owners,
 *     who see and decide only workflow promotion requests there.
 *   - /admin/workflow-feedback: founders / admins / builders, plus workflow
 *     initiative owners, who see only their workflows' feedback there.
 *   - Everything else (users, keys, settings, transcripts, audit) stays
 *     founder-only — the existing requireFounder gate.
 *
 * A department is a user type (users.user_type_id → user_types.type_key).
 * Workflows are authored in git, so their department tags live here, next
 * to the code, and change through review like everything else.
 */

import { WORKFLOW_PACKAGES, type WorkflowManifest } from '@client/workflows';
import { sameEmail } from '@/lib/same-email';

/** user_types.type_key values the workflow tags below refer to. */
export const DEPARTMENT = {
  operations: 'operations',
  accounting: 'accounting',
  sales: 'sales',
  compliance: 'compliance',
} as const;

export type DepartmentKey = (typeof DEPARTMENT)[keyof typeof DEPARTMENT];

/** Roles that see every workflow and every data stream. */
export const WIDE_ACCESS_ROLES: ReadonlySet<string> = new Set(['founder', 'admin', 'builder']);

/** Workflow surface → the departments that run it. */
export const WORKFLOW_DEPARTMENTS: Readonly<Record<string, readonly DepartmentKey[]>> = {
  '/admin/invoice-check': [DEPARTMENT.accounting],
};

export type WorkflowHref = keyof typeof WORKFLOW_DEPARTMENTS;

/** Data-stream surfaces: founder / admin / builder only. */
export const DATA_STREAM_SURFACES: ReadonlySet<string> = new Set([
  '/admin/connections',
  '/admin/scheduler-crons',
  '/admin/agent-invocations',
  '/admin/production-health',
  '/admin/queues',
]);

export interface AccessSubject {
  role: string;
  /** Active department (user type key), or null when none / inactive. */
  departmentKey: string | null;
  /** Lower-cased email; matches a manifest's processOwner. */
  email?: string | null;
  /**
   * workflow key → signed-off live stage (workflow_releases). Absent or
   * missing a key = nothing signed off, so members do not see that packaged
   * workflow (fail closed).
   */
  liveStages?: Readonly<Record<string, string>>;
}

export function workflowPackageForSurface(href: string): WorkflowManifest | null {
  return WORKFLOW_PACKAGES.find((p) => p.manifest.surface === href)?.manifest ?? null;
}

export function isProcessOwnerOf(
  email: string | null | undefined,
  manifest: WorkflowManifest
): boolean {
  return sameEmail(email, manifest.processOwner);
}

export function isAnyProcessOwner(email: string | null | undefined): boolean {
  return WORKFLOW_PACKAGES.some((p) => isProcessOwnerOf(email, p.manifest));
}

export function isAnyInitiativeOwner(email: string | null | undefined): boolean {
  return WORKFLOW_PACKAGES.some((p) => sameEmail(email, p.manifest.initiativeOwner));
}

/**
 * May this person sign off a promotion of `workflowKey`? Founders and admins
 * (IT) for any workflow; the workflow's own process owner (the validator)
 * for that one. The two-person rule (not the proposer) is enforced
 * separately, by the approvals layer and the database.
 */
export function mayApproveWorkflowPromotion(
  subject: Pick<AccessSubject, 'role' | 'email'>,
  workflowKey: string
): boolean {
  if (subject.role === 'founder' || subject.role === 'admin') return true;
  const manifest = WORKFLOW_PACKAGES.find((p) => p.manifest.key === workflowKey)?.manifest;
  return !!manifest && isProcessOwnerOf(subject.email, manifest);
}

export function hasWideAccess(role: string): boolean {
  return WIDE_ACCESS_ROLES.has(role);
}

export function isWorkflowSurface(href: string): boolean {
  return Object.prototype.hasOwnProperty.call(WORKFLOW_DEPARTMENTS, href);
}

export function canAccessWorkflow(subject: AccessSubject, href: string): boolean {
  if (!isWorkflowSurface(href)) return false;
  if (hasWideAccess(subject.role)) return true;

  const inDepartment =
    !!subject.departmentKey &&
    (WORKFLOW_DEPARTMENTS[href] as readonly string[]).includes(subject.departmentKey);

  const manifest = workflowPackageForSurface(href);
  if (!manifest) return inDepartment;

  const live = subject.liveStages?.[manifest.key] ?? null;
  if (
    (live === 'validation' || live === 'production') &&
    isProcessOwnerOf(subject.email, manifest)
  ) {
    return true;
  }
  return live === 'production' && inDepartment;
}

export function canAccessDataStreams(role: string): boolean {
  return hasWideAccess(role);
}

/** May this user see the tile for `href` on the /admin index? */
export function canSeeAdminSurface(subject: AccessSubject, href: string): boolean {
  if (isWorkflowSurface(href)) return canAccessWorkflow(subject, href);
  if (DATA_STREAM_SURFACES.has(href)) return canAccessDataStreams(subject.role);
  if (href === '/admin/approvals') return canSeeApprovals(subject);
  if (href === '/admin/workflow-feedback') {
    return hasWideAccess(subject.role) || isAnyInitiativeOwner(subject.email);
  }
  return subject.role === 'founder';
}

/** Founders see the whole queue; admins and process owners see promotion requests. */
export function canSeeApprovals(subject: Pick<AccessSubject, 'role' | 'email'>): boolean {
  return subject.role === 'founder' || subject.role === 'admin' || isAnyProcessOwner(subject.email);
}

/** Does this user reach ANY part of /admin? Drives the header link + landing. */
export function canAccessAdminSection(subject: AccessSubject): boolean {
  if (hasWideAccess(subject.role)) return true;
  if (canSeeApprovals(subject)) return true;
  if (isAnyInitiativeOwner(subject.email)) return true;
  return Object.keys(WORKFLOW_DEPARTMENTS).some((href) => canAccessWorkflow(subject, href));
}
