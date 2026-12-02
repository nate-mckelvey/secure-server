/**
 * apps/web/lib/auth-helpers.ts
 *
 * Server-side auth gates. Every page, Server Action and route handler that
 * needs a signed-in user goes through one of these; they all share
 * checkActiveSession() (session, second factor, user row, force-reauth):
 *
 *   requireSignedInUser      any active user (/chat, /account)
 *   requireFounder           founder-only admin pages and actions
 *   requireWorkflowAccess    one workflow (department-scoped)
 *   requireDataStreamAccess  founder / admin / builder data streams
 *   requireAdminSectionUser  the /admin index
 *   currentVerifiedUserId    non-redirecting form for catch-all actions
 *   pendingSignInUserId      the /auth/2fa step, second factor still owed
 *
 * `requireFounder()` in detail:
 *   1. Calls `auth()` to load the JWT-backed session.
 *   2. If no session → redirects to /auth/signin with callbackUrl preserved.
 *   3. SELECTs `users.role` for the session user via `lookupUserById` (which
 *      lives in its own module so unit tests can mock it cleanly).
 *   4. If role !== 'founder' → `notFound()` so non-admins can't fingerprint
 *      the existence of admin pages (404 vs 403 leaks information).
 *   5. Returns `{ user }` so the caller can render founder-aware UI.
 *
 * The role lookup is per-request because the JWT does NOT carry `role` —
 * `auth.config.ts` is edge-safe and can't touch the DB. Adding role to the
 * token would require a Phase 1+ refactor of the edge/node split. Per-request
 * lookup is a single indexed PK SELECT (~ms) so the cost is fine for low-
 * volume admin traffic.
 *
 * SECURITY: The `notFound()` choice is deliberate. A `403 Forbidden` would
 * confirm to a random visitor that an admin endpoint exists at the path; a
 * 404 makes admin pages indistinguishable from typo'd URLs. The auth flow
 * itself is what gates access — the 404 is the secondary defense.
 */

import { redirect, notFound } from 'next/navigation';
import type { Session } from 'next-auth';

import type { UserRole } from '@client/db';

import { auth } from '@/auth';
import { lookupUserById, type UserLookupResult } from '@/lib/admin/lookup-user';
import { loadLiveWorkflowStagesSafe } from '@/lib/admin/load-live-workflow-stages';
import {
  canAccessAdminSection,
  canAccessDataStreams,
  canAccessWorkflow,
  hasWideAccess,
  type WorkflowHref,
} from '@/lib/access-model';

export { canAccessAdminSection };

export type FounderUser = {
  id: number;
  email: string;
  name: string | null;
  role: 'founder';
};

/**
 * S93 — pure predicate: was this session signed in (`authTime`, Unix
 * seconds — lib/session-auth-time.ts) before the user's most recent
 * force-reauth event?
 *
 *   - bumpedAt === null  → user has never been force-reauth'd; fresh.
 *   - authTime undefined → the session cannot be dated; treat as STALE.
 *   - bumpedAt > authTime → signed in BEFORE the force-reauth; STALE;
 *     redirect to /auth/signin?reauth=required.
 *   - bumpedAt <= authTime → signed in after (or in the same second as) the
 *     force-reauth; fresh.
 *
 * Compared against `authTime`, never `iat`: Auth.js re-stamps `iat` on every
 * cookie refresh, so an active stolen session would outrun the revocation.
 */
export function isJwtRevoked(opts: {
  authTimeSeconds: number | undefined;
  bumpedAt: Date | null;
}): boolean {
  if (opts.bumpedAt === null) return false;
  if (typeof opts.authTimeSeconds !== 'number') return true;
  return opts.bumpedAt.getTime() > opts.authTimeSeconds * 1000;
}

function readAuthTime(session: Session | null): number | undefined {
  const authTime = session?.user?.authTime;
  return typeof authTime === 'number' ? authTime : undefined;
}

/**
 * S93 — common revocation redirect target. Preserves the caller's
 * callbackPath + sets `reauth=required` so the sign-in page can surface an
 * info banner explaining why the user landed there.
 */
function redirectToReauthRequired(callbackPath: string): never {
  const params = new URLSearchParams({ callbackUrl: callbackPath, reauth: 'required' });
  redirect(`/auth/signin?${params.toString()}`);
}

/**
 * Require the current request's session user to have role='founder'. Use
 * inside admin route server components / actions / loaders.
 *
 * @param callbackPath - relative URL to redirect back to after signin if the
 *   caller is unauthenticated. Defaults to '/admin' (the admin index).
 *
 * Throws via `redirect()` (no session, malformed session, or soft-deleted
 * user) or `notFound()` (non-founder role); both abort the React render.
 * Return type is the founder user shape for the happy path only.
 */
export async function requireFounder(callbackPath = '/admin'): Promise<FounderUser> {
  const user = await requireActiveUser(callbackPath);
  if (user.role !== 'founder') {
    notFound();
  }

  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: 'founder',
  };
}

type ActiveSessionCheck =
  | { ok: true; user: UserLookupResult }
  | { ok: false; reason: 'signed_out' | 'two_factor_pending' | 'revoked' };

/**
 * The checks every gate shares: a signed-in session that has passed its
 * second factor, for a user row that still exists, not soft-deleted, whose
 * sign-in survives the S93 force-reauth check.
 *
 * The 2FA check is here as well as in middleware because Server Actions and
 * route handlers must not depend on middleware having run for their path
 * (several 2FA confirm pages are public prefixes). `allowPendingTwoFactor`
 * skips only that check, for the sign-in second-factor step itself
 * (pendingSignInUserId).
 */
async function checkActiveSession(
  opts: { allowPendingTwoFactor?: boolean } = {}
): Promise<ActiveSessionCheck> {
  const session = await auth();
  const userId = Number(session?.user?.id);
  if (!session?.user?.id || !Number.isFinite(userId) || userId <= 0) {
    return { ok: false, reason: 'signed_out' };
  }

  if (session.user.requires2faVerification === true && !opts.allowPendingTwoFactor) {
    return { ok: false, reason: 'two_factor_pending' };
  }

  const user = await lookupUserById(userId);
  if (!user || user.deletedAt !== null) {
    return { ok: false, reason: 'signed_out' };
  }

  if (
    isJwtRevoked({ authTimeSeconds: readAuthTime(session), bumpedAt: user.sessionVersionBumpedAt })
  ) {
    return { ok: false, reason: 'revoked' };
  }

  return { ok: true, user };
}

/** Redirecting form of checkActiveSession for pages, actions and routes. */
async function requireActiveUser(callbackPath: string): Promise<UserLookupResult> {
  const check = await checkActiveSession();
  if (check.ok) return check.user;
  if (check.reason === 'revoked') redirectToReauthRequired(callbackPath);
  const params = new URLSearchParams({ callbackUrl: callbackPath });
  const target = check.reason === 'two_factor_pending' ? '/auth/2fa' : '/auth/signin';
  redirect(`${target}?${params.toString()}`);
}

/**
 * Non-redirecting form for Server Actions that catch every throw and return
 * a serialized error (Next's redirect() would be swallowed there): the
 * verified session user's id, or null.
 */
export async function currentVerifiedUserId(): Promise<number | null> {
  const check = await checkActiveSession();
  return check.ok ? check.user.id : null;
}

/**
 * The session user's id on the sign-in second-factor step (/auth/2fa: TOTP,
 * email code, passkey, push, trusted-device bypass), where the session may
 * still owe its second factor. Every other check still applies — the user
 * row exists, is not soft-deleted and has not been force-reauth'd. Null
 * when there is no such session; callers fail closed.
 */
export async function pendingSignInUserId(): Promise<number | null> {
  const check = await checkActiveSession({ allowPendingTwoFactor: true });
  return check.ok ? check.user.id : null;
}

export type AccessUser = {
  id: number;
  email: string;
  name: string | null;
  role: UserRole;
  departmentKey: string | null;
  /** Signed-off live stage per workflow package; empty for wide-access roles (they bypass it). */
  liveStages: Readonly<Record<string, string>>;
};

async function toAccessUser(user: UserLookupResult): Promise<AccessUser> {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role as UserRole,
    departmentKey: user.departmentKey ?? null,
    liveStages: hasWideAccess(user.role) ? {} : await loadLiveWorkflowStagesSafe(),
  };
}

/**
 * Gate for one workflow surface (department-scoped) — its pages, server
 * actions, and export routes. founder / admin / builder pass; members pass
 * only when the workflow is tagged with their department
 * (lib/access-model.ts WORKFLOW_DEPARTMENTS). Everyone else gets notFound().
 */
export async function requireWorkflowAccess(
  workflow: WorkflowHref,
  callbackPath: string = workflow
): Promise<AccessUser> {
  const user = await toAccessUser(await requireActiveUser(callbackPath));
  if (!canAccessWorkflow(user, workflow)) {
    notFound();
  }
  return user;
}

/**
 * Gate for data-stream surfaces (connections, crons,
 * agent runs, queues, health): founder / admin / builder only.
 */
export async function requireDataStreamAccess(callbackPath: string): Promise<AccessUser> {
  const user = await toAccessUser(await requireActiveUser(callbackPath));
  if (!canAccessDataStreams(user.role)) {
    notFound();
  }
  return user;
}

/**
 * Gate for the /admin index: anyone who can see at least one admin surface.
 * The index filters its tiles per surface; each destination still runs its
 * own gate.
 */
export async function requireAdminSectionUser(callbackPath = '/admin'): Promise<AccessUser> {
  const user = await toAccessUser(await requireActiveUser(callbackPath));
  if (!canAccessAdminSection(user)) {
    notFound();
  }
  return user;
}

/**
 * S93 — `requireSignedInUser()` is the canonical gate for non-admin
 * signed-in surfaces (e.g. /chat). Returns ANY active user row (regardless
 * of role) and enforces the admin-initiated force-reauthentication
 * revocation check. Use at the top of Server Components / Server Actions
 * on routes that require sign-in but not founder / team membership.
 *
 *   1. Calls `auth()` to load the JWT-backed session.
 *   2. If no session → redirects to /auth/signin with callbackUrl
 *      preserved.
 *   3. Looks up the user row; if missing OR soft-deleted, redirects to
 *      /auth/signin (stale cookie).
 *   4. Runs the S93 force-reauth revocation check; if revoked, redirects
 *      to /auth/signin?reauth=required.
 *   5. Returns `{ id, email, name, role }` for ownership-scoped queries.
 *
 * Does NOT enforce role — any role can pass. For narrowed gates use
 * `requireFounder`, `requireWorkflowAccess`, `requireDataStreamAccess`, or
 * `requireAdminSectionUser`.
 */
export type SignedInUser = AccessUser;

export async function requireSignedInUser(callbackPath: string): Promise<SignedInUser> {
  return await toAccessUser(await requireActiveUser(callbackPath));
}
