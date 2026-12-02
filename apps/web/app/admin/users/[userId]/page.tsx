/**
 * /admin/users/[userId] — S84 admin detail surface for a single user.
 *
 * Server component, founder-only. Renders identity + 2 FK-linked sub-tables
 * (chat_sessions via ownerUserId; agent_invocations via userId). Per Q3
 * sign-off: NO service_orders sub-table (users has no tenantId FK).
 *
 * Pure observability — NO mutations (user account state changes have auth
 * blast radius; deferred to S85+ Server Action surface per S84 Q4
 * pre-commit).
 */

import { notFound } from 'next/navigation';
import Link from 'next/link';

import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  Container,
  Heading,
  Stack,
  Text,
} from '@client/ui';

import { requireFounder } from '@/lib/auth-helpers';
import { isCredentialsLoginEnabled } from '@/lib/credentials-auth/credentials-login-flag';
import {
  loadUserDetail,
  type UserDetail,
  type GdprEraseJobSummary,
  type ForceReauthEvent,
  type ForceDisable2faEvent,
} from '@/lib/admin/load-user-detail';
import type { UserRole, ChatSession, AgentInvocation, ChatSessionStatus } from '@client/db';

import { adminScopedQuery } from '@client/shared';
import { asc, db, eq, userTypes } from '@client/db';

import { assignUserTypeAction, setUserRoleAction } from '../user-management-actions';
import {
  ASSIGNABLE_ROLE_LABELS,
  ASSIGNABLE_USER_ROLES,
  type AssignableUserRole,
} from '../_lib/user-management-action-types';
import { ConfirmSoftDeleteModal } from '../_components/confirm-soft-delete-modal';
import { ConfirmGdprEraseModal } from '../_components/confirm-gdpr-erase-modal';
import { ConfirmForceReauthModal } from '../_components/confirm-force-reauth-modal';
import { ConfirmForceDisable2faModal } from '../_components/confirm-force-disable-2fa-modal';
import { ConfirmSetPasswordModal } from '../_components/confirm-set-password-modal';
import { formatDateTime } from '@/lib/format/date';
import { RoleBadge } from '../_components/role-badge';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ userId: string }>;
}

export default async function AdminUserDetailPage({ params }: PageProps) {
  const { userId: idRaw } = await params;
  const userId = Number(idRaw);
  if (!Number.isFinite(userId) || userId <= 0) notFound();

  const founder = await requireFounder(`/admin/users/${userId}`);
  const credentialsLoginEnabled = isCredentialsLoginEnabled();

  const detail = await loadUserDetail(userId);
  if (!detail) notFound();

  const activeTypes = await adminScopedQuery('admin.user_detail.type_dropdown', async () =>
    db
      .select({
        id: userTypes.id,
        label: userTypes.label,
        devjockAgentId: userTypes.devjockAgentId,
      })
      .from(userTypes)
      .where(eq(userTypes.active, true))
      .orderBy(asc(userTypes.label))
      .limit(200)
  );

  return (
    <Container className="py-8">
      <Stack className="gap-2 mb-6">
        <Text className="text-sm text-muted-foreground">
          Admin · signed in as <span className="font-medium">{founder.email}</span>
          {' · '}
          <Link href="/admin/users" className="underline hover:no-underline">
            Back to users
          </Link>
        </Text>
        <Heading className="text-2xl font-semibold">user #{String(detail.user.id)}</Heading>
        <Text className="text-sm text-muted-foreground">
          S84 admin detail · <RoleBadge role={detail.user.role} className="ml-1" />
          {detail.user.deletedAt !== null && (
            <>
              {' · '}
              <span className="inline-block px-2 py-0.5 rounded font-mono text-[10px] bg-red-100 text-red-800">
                soft-deleted
              </span>
            </>
          )}
        </Text>
      </Stack>

      {detail.user.deletedAt !== null && <SoftDeletedBanner deletedAt={detail.user.deletedAt} />}

      <Stack className="gap-6">
        <IdentitySection detail={detail} />
        <UserTypeSection
          userId={Number(detail.user.id)}
          currentTypeId={detail.user.userTypeId ?? null}
          activeTypes={activeTypes}
        />
        <AccessRoleSection
          userId={Number(detail.user.id)}
          currentRole={detail.user.role}
          isSelf={Number(detail.user.id) === Number(founder.id)}
        />
        {detail.mostRecentGdprEraseJob && (
          <GdprEraseProgressBanner gdpr={detail.mostRecentGdprEraseJob} />
        )}
        <ActionsSection
          userId={Number(detail.user.id)}
          userEmail={detail.user.email}
          userRole={detail.user.role}
          deletedAt={detail.user.deletedAt}
          actorId={Number(founder.id)}
        />
        <ForceReauthActionsSection
          userId={Number(detail.user.id)}
          userEmail={detail.user.email}
          userRole={detail.user.role}
          deletedAt={detail.user.deletedAt}
          actorId={Number(founder.id)}
          sessionVersionBumpedAt={detail.user.sessionVersionBumpedAt}
          recentEvents={detail.recentForceReauthEvents}
        />
        <ForceDisable2faActionsSection
          userId={Number(detail.user.id)}
          userEmail={detail.user.email}
          userRole={detail.user.role}
          deletedAt={detail.user.deletedAt}
          actorId={Number(founder.id)}
          twoFactorEnabledAt={detail.user.twoFactorEnabledAt}
          recentEvents={detail.recentForceDisable2faEvents}
        />
        <SetPasswordActionsSection
          userId={Number(detail.user.id)}
          userEmail={detail.user.email}
          userRole={detail.user.role}
          deletedAt={detail.user.deletedAt}
          actorId={Number(founder.id)}
          credentialsLoginEnabled={credentialsLoginEnabled}
        />
        <GdprEraseActionsSection
          userId={Number(detail.user.id)}
          userEmail={detail.user.email}
          userRole={detail.user.role}
          deletedAt={detail.user.deletedAt}
          actorId={Number(founder.id)}
        />
        <ChatSessionsSection chatSessions={detail.chatSessions} userId={Number(detail.user.id)} />
        <AgentInvocationsSection
          invocations={detail.agentInvocations}
          userId={Number(detail.user.id)}
        />
      </Stack>
    </Container>
  );
}

// ---------------------------------------------------------------------------
// User type assignment (drives which orchestrator /chat routes to)
// ---------------------------------------------------------------------------

function UserTypeSection({
  userId,
  currentTypeId,
  activeTypes,
}: {
  userId: number;
  currentTypeId: number | null;
  activeTypes: Array<{ id: number; label: string; devjockAgentId: number | null }>;
}) {
  const current = activeTypes.find((t) => t.id === currentTypeId);
  return (
    <Card>
      <CardHeader>
        <CardTitle>User type</CardTitle>
        <CardDescription>
          Business role (Admin, Accounting, Operations, …). The type&apos;s orchestrator agent is
          what this user&apos;s chat talks to; no type = the portal-default orchestrator. Types are
          managed at /admin/user-types. Admin-section access is separate (founder role).
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          action={async (formData: FormData) => {
            'use server';
            await assignUserTypeAction(formData);
          }}
          className="flex flex-wrap items-end gap-3"
        >
          <input type="hidden" name="userId" value={userId} />
          <label className="grid gap-1 text-sm">
            <span className="text-muted-foreground">Type</span>
            <select
              name="userTypeId"
              defaultValue={currentTypeId ?? ''}
              className="rounded border px-2 py-1.5"
            >
              <option value="">— none (portal default) —</option>
              {activeTypes.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                  {t.devjockAgentId ? ` (agent ${t.devjockAgentId})` : ' (portal default)'}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            className="rounded bg-gray-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-gray-700"
          >
            Save
          </button>
          {currentTypeId !== null && current === undefined && (
            <Text className="text-sm text-amber-700">
              Current type #{currentTypeId} is inactive — chat falls back to the portal default
              until re-assigned or the type is reactivated.
            </Text>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Access role
// ---------------------------------------------------------------------------

function AccessRoleSection({
  userId,
  currentRole,
  isSelf,
}: {
  userId: number;
  currentRole: UserRole;
  isSelf: boolean;
}) {
  const locked = currentRole === 'founder' || isSelf;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Access role</CardTitle>
        <CardDescription>
          Members (&lsquo;operator&rsquo; staff and &lsquo;client_user&rsquo;) see only the
          workflows released to their department; &lsquo;builder&rsquo; and &lsquo;admin&rsquo; see
          every workflow and the data streams. Founder roles are never changed from this surface.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {locked ? (
          <Text className="text-sm text-muted-foreground">
            {currentRole === 'founder'
              ? 'This user is a founder — role changes are a deliberate out-of-band operation.'
              : 'You cannot change your own role.'}
          </Text>
        ) : (
          <form
            action={async (formData: FormData) => {
              'use server';
              await setUserRoleAction(formData);
            }}
            className="flex flex-wrap items-end gap-3"
          >
            <input type="hidden" name="userId" value={userId} />
            <label className="grid gap-1 text-sm">
              <span className="text-muted-foreground">Role</span>
              <select name="role" defaultValue={currentRole} className="rounded border px-2 py-1.5">
                {ASSIGNABLE_USER_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {ASSIGNABLE_ROLE_LABELS[r]}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="submit"
              className="rounded bg-gray-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-gray-700"
            >
              Save
            </button>
            {!ASSIGNABLE_USER_ROLES.includes(currentRole as AssignableUserRole) && (
              <Text className="text-sm text-amber-700">
                Current role &lsquo;{currentRole}&rsquo; is a legacy team role — saving replaces it
                with the selected role.
              </Text>
            )}
          </form>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// S93 — Force-reauthentication action + recent-events audit trail
// ---------------------------------------------------------------------------

function ForceReauthActionsSection({
  userId,
  userEmail,
  userRole,
  deletedAt,
  actorId,
  sessionVersionBumpedAt,
  recentEvents,
}: {
  userId: number;
  userEmail: string;
  userRole: UserRole;
  deletedAt: Date | null;
  actorId: number;
  sessionVersionBumpedAt: Date | null;
  recentEvents: ForceReauthEvent[];
}) {
  const isSelf = userId === actorId;
  const isOtherFounder = userRole === 'founder' && !isSelf;
  const isSoftDeleted = deletedAt !== null;
  const buttonsSuppressed = isSelf || isOtherFounder || isSoftDeleted;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Force re-authentication (session-revocation)</CardTitle>
        <CardDescription>
          Stamps <code className="font-mono">users.session_version_bumped_at</code> to{' '}
          <code className="font-mono">NOW()</code>. Auth helpers redirect the user to Google sign-in
          on their next protected-route page load (sign-in time comparison). The user
          re-authenticates and access restores immediately. Reversible by the user simply signing in
          again. Audit trail captured below.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isSelf ? (
          <Text className="text-sm text-muted-foreground">
            Cannot force-reauth your own account (self-protection). Use a separate device + a
            different admin if you really need to invalidate your own session.
          </Text>
        ) : isOtherFounder ? (
          <Text className="text-sm text-muted-foreground">
            Cannot force-reauth another founder&apos;s account (founder-protection). Multi-founder
            coordination required outside the admin UI.
          </Text>
        ) : isSoftDeleted ? (
          <Text className="text-sm text-muted-foreground">
            Pre-condition not met: user is soft-deleted (
            <span className="font-mono">deleted_at IS NOT NULL</span>). Soft-deleted users are
            already blocked from sign-in; force-reauth here would be a no-op. Un-soft-delete the
            user first if you need to force-reauth them.
          </Text>
        ) : (
          <div className="flex gap-3 items-center mb-3">
            <ConfirmForceReauthModal userId={userId} userEmail={userEmail} />
            <Text className="text-xs text-muted-foreground">
              {sessionVersionBumpedAt !== null
                ? `Last forced re-auth: ${formatDateTime(sessionVersionBumpedAt)} UTC.`
                : 'No prior force-reauth events recorded for this user.'}
            </Text>
          </div>
        )}
        {!buttonsSuppressed && recentEvents.length > 0 && (
          <div className="mt-2 border-t pt-3">
            <div className="text-xs text-muted-foreground uppercase tracking-wide mb-2">
              Recent force-reauth events (last 5)
            </div>
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="text-left text-muted-foreground border-b border-border">
                  <th className="py-1 pr-3">When (UTC)</th>
                  <th className="py-1 pr-3">By</th>
                  <th className="py-1 pr-3">Source</th>
                  <th className="py-1 pr-3">Reference</th>
                </tr>
              </thead>
              <tbody>
                {recentEvents.map((e) => (
                  <tr
                    key={e.auditLogId}
                    className="border-b border-border last:border-b-0 align-top"
                  >
                    <td className="py-1 pr-3 font-mono text-[10px]">
                      {formatDateTime(e.occurredAt)}
                    </td>
                    <td className="py-1 pr-3 font-mono">
                      {e.requestedByUserId !== null ? `user#${e.requestedByUserId}` : '—'}
                    </td>
                    <td className="py-1 pr-3 font-mono">{e.requestSource ?? '—'}</td>
                    <td className="py-1 pr-3 break-all">{e.requestReference ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// S100 — Admin force-disable 2FA + recent-events audit trail
// ---------------------------------------------------------------------------

function ForceDisable2faActionsSection({
  userId,
  userEmail,
  userRole,
  deletedAt,
  actorId,
  twoFactorEnabledAt,
  recentEvents,
}: {
  userId: number;
  userEmail: string;
  userRole: UserRole;
  deletedAt: Date | null;
  actorId: number;
  twoFactorEnabledAt: Date | null;
  recentEvents: ForceDisable2faEvent[];
}) {
  const isSelf = userId === actorId;
  const isOtherFounder = userRole === 'founder' && !isSelf;
  const isSoftDeleted = deletedAt !== null;
  const notEnrolled = twoFactorEnabledAt === null;
  const buttonsSuppressed = isSelf || isOtherFounder || isSoftDeleted || notEnrolled;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Force-disable 2FA (support escape hatch)</CardTitle>
        <CardDescription>
          Drops user from 2-factor to 1-factor (Google OAuth only). Use when the S99 self-service
          disable flow at <code className="font-mono">/account/security/2fa/disable</code> is
          unavailable to the user (lost authenticator AND exhausted recovery codes). Runs the same
          4-step disable sequence as the self-service flow (disable secret + drop unused codes +
          flip <code className="font-mono">two_factor_enabled_at</code> + bump{' '}
          <code className="font-mono">session_version_bumped_at</code>) WITHOUT the second-factor
          verify — admin presence IS the gate. Type-to-confirm required (subject email).
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isSelf ? (
          <Text className="text-sm text-muted-foreground">
            Cannot force-disable your own 2FA (self-protection). Use the self-service flow at{' '}
            <code className="font-mono">/account/security/2fa/disable</code> instead.
          </Text>
        ) : isOtherFounder ? (
          <Text className="text-sm text-muted-foreground">
            Cannot force-disable another founder&apos;s 2FA (founder-protection). Multi-founder
            coordination required outside the admin UI.
          </Text>
        ) : isSoftDeleted ? (
          <Text className="text-sm text-muted-foreground">
            Pre-condition not met: user is soft-deleted (
            <span className="font-mono">deleted_at IS NOT NULL</span>). Soft-deleted users are
            already blocked from sign-in; force-disable would be a no-op. Un-soft-delete first if
            needed.
          </Text>
        ) : notEnrolled ? (
          <Text className="text-sm text-muted-foreground">
            Two-factor authentication is NOT enabled for this user (
            <span className="font-mono">users.two_factor_enabled_at IS NULL</span>). Nothing to
            disable.
          </Text>
        ) : (
          <div className="flex gap-3 items-center mb-3">
            <ConfirmForceDisable2faModal userId={userId} userEmail={userEmail} />
            <Text className="text-xs text-muted-foreground">
              2FA enabled since {formatDateTime(twoFactorEnabledAt)} UTC.
            </Text>
          </div>
        )}
        {!buttonsSuppressed && recentEvents.length > 0 && (
          <div className="mt-2 border-t pt-3">
            <div className="text-xs text-muted-foreground uppercase tracking-wide mb-2">
              Recent force-disable-2FA events (last 5)
            </div>
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="text-left text-muted-foreground border-b border-border">
                  <th className="py-1 pr-3">When (UTC)</th>
                  <th className="py-1 pr-3">By</th>
                  <th className="py-1 pr-3">Source</th>
                  <th className="py-1 pr-3">Codes dropped</th>
                  <th className="py-1 pr-3">Reference</th>
                </tr>
              </thead>
              <tbody>
                {recentEvents.map((e) => (
                  <tr
                    key={e.auditLogId}
                    className="border-b border-border last:border-b-0 align-top"
                  >
                    <td className="py-1 pr-3 font-mono text-[10px]">
                      {formatDateTime(e.occurredAt)}
                    </td>
                    <td className="py-1 pr-3 font-mono">
                      {e.requestedByUserId !== null ? `user#${e.requestedByUserId}` : '—'}
                    </td>
                    <td className="py-1 pr-3 font-mono">{e.requestSource ?? '—'}</td>
                    <td className="py-1 pr-3 font-mono">
                      {e.deletedRecoveryCodes !== null ? String(e.deletedRecoveryCodes) : '—'}
                    </td>
                    <td className="py-1 pr-3 break-all">{e.requestReference ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// S299 — TEAM SET-PASSWORD path (founder-gated). Stages a bcrypt credential so
// a Google-only team member can use the DORMANT credentials login once the founder
// flips CREDENTIALS_LOGIN_ENABLED. Self IS allowed (additive provisioning);
// suppressed for OTHER founders (founder-protection) + soft-deleted users
// (staging is pointless — sign-in is blocked anyway). The Server Action
// enforces founder-protection + type-to-confirm server-side.
// ---------------------------------------------------------------------------

function SetPasswordActionsSection({
  userId,
  userEmail,
  userRole,
  deletedAt,
  actorId,
  credentialsLoginEnabled,
}: {
  userId: number;
  userEmail: string;
  userRole: UserRole;
  deletedAt: Date | null;
  actorId: number;
  credentialsLoginEnabled: boolean;
}) {
  const isSelf = userId === actorId;
  const isOtherFounder = userRole === 'founder' && !isSelf;
  const isSoftDeleted = deletedAt !== null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Set / change password (credentials login)</CardTitle>
        <CardDescription>
          Stages a bcrypt password in <code className="font-mono">user_credentials</code> so this
          user can sign in with email + password — the same hashing the legacy-client migration +
          the forgot-password reset use (single writer, no fork). <strong>Additive</strong>: does
          NOT touch Google sign-in or any active session (no session bump). Re-setting rotates the
          password + invalidates outstanding reset links. Type-to-confirm (subject email) required.
          {credentialsLoginEnabled ? (
            <>
              {' '}
              Credentials login is currently <span className="font-mono">ON</span>.
            </>
          ) : (
            <>
              {' '}
              Credentials login is currently <span className="font-mono">OFF</span> — this stages
              the password; it becomes usable once{' '}
              <code className="font-mono">CREDENTIALS_LOGIN_ENABLED</code> is enabled.
            </>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isOtherFounder ? (
          <Text className="text-sm text-muted-foreground">
            Cannot set another founder&apos;s password (founder-protection). Multi-founder
            coordination required outside the admin UI.
          </Text>
        ) : isSoftDeleted ? (
          <Text className="text-sm text-muted-foreground">
            User is soft-deleted (<span className="font-mono">deleted_at IS NOT NULL</span>) —
            sign-in is blocked regardless, so staging a password is pointless. Un-soft-delete first
            if needed.
          </Text>
        ) : (
          <div className="flex gap-3 items-center">
            <ConfirmSetPasswordModal
              userId={userId}
              userEmail={userEmail}
              credentialsLoginEnabled={credentialsLoginEnabled}
            />
            <Text className="text-xs text-muted-foreground">
              {isSelf
                ? 'Set your own email+password credential (no out-of-band transmission).'
                : 'Stage / rotate this team member’s email+password credential.'}
            </Text>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// S91 — GDPR-erasure actions + progress banner
// ---------------------------------------------------------------------------

function GdprEraseActionsSection({
  userId,
  userEmail,
  userRole,
  deletedAt,
  actorId,
}: {
  userId: number;
  userEmail: string;
  userRole: UserRole;
  deletedAt: Date | null;
  actorId: number;
}) {
  const isSelf = userId === actorId;
  const isOtherFounder = userRole === 'founder' && !isSelf;
  const notYetSoftDeleted = deletedAt === null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>GDPR full erasure (cascade)</CardTitle>
        <CardDescription>
          Enqueues the S91 GDPR-erasure cascade (4 effects; 2 SKIPPED at S91 per element 5
          schema-gap defensive omission — chat_messages.deleted_at + agent_invocations.deleted_at
          columns missing in current schema; 2 ACTIVE — audit_log payload redaction acceleration +
          send GDPR-completion email via Resend). Retention-hold semantics: user row NOT
          hard-deleted; 30-day legal hold from request time. Pre-condition: soft-delete must have
          already run.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isSelf ? (
          <div className="text-sm text-muted-foreground">
            Cannot GDPR-erase your own account (self-protection). Use a separate device + a
            different admin if you really need to lock yourself out.
          </div>
        ) : isOtherFounder ? (
          <div className="text-sm text-muted-foreground">
            Cannot GDPR-erase another founder&apos;s account (founder-protection). Founder- removal
            requires multi-founder coordination outside the admin UI.
          </div>
        ) : notYetSoftDeleted ? (
          <div className="text-sm text-muted-foreground">
            Pre-condition not met: user is NOT soft-deleted (
            <span className="font-mono">deleted_at IS NULL</span>). Run the Soft-delete action
            first; then this GDPR-erasure becomes available.
          </div>
        ) : (
          <ConfirmGdprEraseModal userId={userId} userEmail={userEmail} />
        )}
      </CardContent>
    </Card>
  );
}

/**
 * S91 — GdprEraseProgressBanner: clone of S90 CascadeProgressBanner with
 * surgical edits for the gdpr_erasure class.
 */
function GdprEraseProgressBanner({ gdpr }: { gdpr: GdprEraseJobSummary }) {
  const containerClass = gdprBannerClass(gdpr.status);
  const titlePrefix = gdprBannerTitlePrefix(gdpr.status);
  return (
    <div className={`border rounded p-4 ${containerClass}`}>
      <div className="flex items-baseline justify-between gap-3 mb-2">
        <div className="font-semibold">
          {titlePrefix} · gdpr-erasure · {gdpr.stepsCompleted}/{gdpr.totalSteps} steps
        </div>
        {gdpr.status === 'running' && <span className="text-xs">Refresh to update</span>}
      </div>
      <p className="text-sm">{gdpr.lastEventLabel}</p>
      <p className="text-xs mt-2 font-mono break-all">
        idempotencyKey: {gdpr.idempotencyKey}
        {gdpr.jobId !== null && (
          <>
            <br />
            jobId: {gdpr.jobId}
          </>
        )}
        {gdpr.requestSource !== null && (
          <>
            <br />
            requestSource: {gdpr.requestSource}
          </>
        )}
        <br />
        started: {formatDateTime(gdpr.startedAt)} · last event: {formatDateTime(gdpr.lastEventAt)}
        {gdpr.attemptsObserved > 1 && (
          <>
            <br />
            attempts observed: {gdpr.attemptsObserved}
          </>
        )}
      </p>
    </div>
  );
}

function gdprBannerClass(status: GdprEraseJobSummary['status']): string {
  switch (status) {
    case 'completed':
      return 'bg-green-50 border-green-200 text-green-900';
    case 'failed':
      return 'bg-red-50 border-red-200 text-red-900';
    case 'running':
      return 'bg-amber-50 border-amber-200 text-amber-900';
  }
}

function gdprBannerTitlePrefix(status: GdprEraseJobSummary['status']): string {
  switch (status) {
    case 'completed':
      return 'COMPLETED';
    case 'failed':
      return 'FAILED (dead-lettered)';
    case 'running':
      return 'RUNNING';
  }
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function SoftDeletedBanner({ deletedAt }: { deletedAt: Date }) {
  return (
    <div className="mb-6 border border-red-200 bg-red-50 rounded p-4">
      <div className="font-semibold text-red-900 mb-1">SOFT-DELETED — this user is inactive</div>
      <p className="text-sm text-red-900">
        <code className="font-mono">deleted_at = {formatDateTime(deletedAt)}</code>. Session-flow
        logins are blocked (auth-helpers redirects to /auth/signin). Hard delete is a two-person
        admin op (§23.6).
      </p>
    </div>
  );
}

function IdentitySection({ detail }: { detail: UserDetail }) {
  const u = detail.user;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Identity</CardTitle>
        <CardDescription>Row metadata + auth identity.</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
          <Field label="userId" value={String(u.id)} mono />
          <Field label="Email" value={u.email} mono />
          <Field label="Name" value={u.name ?? '—'} />
          <Field label="Role" value={u.role} mono />
          <Field label="Google SSO ID" value={u.googleSsoId ?? '—'} mono />
          <Field
            label="Email verified at"
            value={u.emailVerified !== null ? formatDateTime(u.emailVerified) : '—'}
            mono
          />
          <Field label="Image URL" value={u.image ?? '—'} mono />
          <Field
            label="Deleted at"
            value={u.deletedAt !== null ? formatDateTime(u.deletedAt) : '—'}
            mono
          />
          <Field
            label="Session version bumped at"
            value={
              u.sessionVersionBumpedAt !== null ? formatDateTime(u.sessionVersionBumpedAt) : '—'
            }
            mono
          />
          <Field label="Created at" value={formatDateTime(u.createdAt)} mono />
          <Field label="Updated at" value={formatDateTime(u.updatedAt)} mono />
        </div>
      </CardContent>
    </Card>
  );
}

function ActionsSection({
  userId,
  userEmail,
  userRole,
  deletedAt,
  actorId,
}: {
  userId: number;
  userEmail: string;
  userRole: UserRole;
  deletedAt: Date | null;
  actorId: number;
}) {
  // S89 mutation surface — soft-delete + un-soft-delete reversible pair.
  // UI-level SELF-PROTECTION: suppress both buttons when the target is the
  // actor (server-side defense via SelfDeleteForbiddenError covers crafted POSTs).
  // UI-level FOUNDER-PROTECTION: suppress both buttons when the target is
  // another founder (server-side defense via FounderDeleteForbiddenError covers
  // crafted POSTs).
  const isSelf = userId === actorId;
  const isOtherFounder = userRole === 'founder' && !isSelf;
  const buttonsSuppressed = isSelf || isOtherFounder;
  const currentlyDeleted = deletedAt !== null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Actions</CardTitle>
        <CardDescription>
          Account-state soft-delete (reversible). For user-driven GDPR Art. 17 / CCPA §1798.105
          erasure requests, this UI records the off-channel signal; admin can also initiate for
          internal offboarding. Tenant-side data (chat_sessions / service_orders /
          agent_invocations) is NOT cascaded per the [US] narrow-scope rule — full GDPR erasure of
          authored content requires a separate orchestrator. Sentry breadcrumb at warning level on
          every transition.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {buttonsSuppressed ? (
          <Text className="text-sm text-muted-foreground">
            {isSelf
              ? 'Soft-delete is disabled for your own account (self-protection).'
              : 'Soft-delete is disabled for other founders (founder-protection). Founder-removal requires multi-founder coordination outside the admin UI.'}
          </Text>
        ) : (
          <div className="flex gap-3 items-center">
            {currentlyDeleted ? (
              <ConfirmSoftDeleteModal
                userId={userId}
                userEmail={userEmail}
                transitionKind="un_soft_delete"
              />
            ) : (
              <ConfirmSoftDeleteModal
                userId={userId}
                userEmail={userEmail}
                transitionKind="soft_delete"
              />
            )}
            <Text className="text-xs text-muted-foreground">
              {currentlyDeleted
                ? 'User is currently soft-deleted; restore to allow sign-in.'
                : 'User is currently active; soft-delete to block sign-in.'}
            </Text>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ChatSessionsSection({
  chatSessions,
  userId,
}: {
  chatSessions: ChatSession[];
  userId: number;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Chat sessions (owned)</CardTitle>
        <CardDescription>
          {chatSessions.length === 0
            ? 'No chat_sessions linked via owner_user_id FK.'
            : `${chatSessions.length} sessions owned by this user (capped at 500).`}
          {chatSessions.length > 0 && (
            <>
              {' · '}
              <a
                href={`/api/admin/chat-sessions/export?format=csv&clientId=${userId}`}
                className="underline hover:no-underline font-mono text-xs"
              >
                Export CSV (all sessions for this user's clients)
              </a>
            </>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {chatSessions.length === 0 ? (
          <Text className="text-sm text-muted-foreground">No sessions.</Text>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="text-left text-muted-foreground border-b border-border">
                  <th className="py-2 pr-3">Session</th>
                  <th className="py-2 pr-3">Name</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Client</th>
                  <th className="py-2 pr-3">Last message</th>
                  <th className="py-2 pr-3">Created</th>
                </tr>
              </thead>
              <tbody>
                {chatSessions.map((s) => (
                  <tr
                    key={String(s.id)}
                    className="border-b border-border last:border-b-0 align-top"
                  >
                    <td className="py-2 pr-3 font-mono">
                      <Link
                        href={`/admin/chat-sessions/${String(s.id)}`}
                        className="underline hover:no-underline"
                      >
                        chat_session#{String(s.id)}
                      </Link>
                    </td>
                    <td className="py-2 pr-3 break-all">{s.name}</td>
                    <td className="py-2 pr-3">
                      <StatusBadge status={s.status} />
                    </td>
                    <td className="py-2 pr-3 font-mono text-[11px]">
                      {s.clientId !== null ? (
                        <Link
                          href="/admin/company-account"
                          className="underline hover:no-underline"
                        >
                          client#{String(s.clientId)}
                        </Link>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="py-2 pr-3 font-mono text-[10px] text-muted-foreground">
                      {formatDateTime(s.lastMessageAt)}
                    </td>
                    <td className="py-2 pr-3 font-mono text-[10px] text-muted-foreground">
                      {formatDateTime(s.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function AgentInvocationsSection({
  invocations,
  userId,
}: {
  invocations: AgentInvocation[];
  userId: number;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Agent invocations (direct)</CardTitle>
        <CardDescription>
          {invocations.length === 0
            ? 'No agent_invocations linked via user_id FK (no direct admin/internal LLM calls attributed to this user).'
            : `${invocations.length} direct invocations attributed to this user (capped at 500).`}
          {invocations.length > 0 && (
            <>
              {' · '}
              <a
                href={`/api/admin/agent-invocations/export?parentType=user&parentId=${userId}&format=csv`}
                className="underline hover:no-underline font-mono text-xs"
              >
                Export CSV
              </a>
            </>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {invocations.length === 0 ? (
          <Text className="text-sm text-muted-foreground">No invocations.</Text>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="text-left text-muted-foreground border-b border-border">
                  <th className="py-2 pr-3">Invocation</th>
                  <th className="py-2 pr-3">Agent</th>
                  <th className="py-2 pr-3">Model</th>
                  <th className="py-2 pr-3">Tokens (in / out)</th>
                  <th className="py-2 pr-3">Cost (USD)</th>
                  <th className="py-2 pr-3">Started → Completed</th>
                  <th className="py-2 pr-3">Error</th>
                </tr>
              </thead>
              <tbody>
                {invocations.map((inv) => {
                  const cost = `$${Number.parseFloat(String(inv.costUsd ?? '0')).toFixed(4)}`;
                  return (
                    <tr
                      key={String(inv.id)}
                      className="border-b border-border last:border-b-0 align-top"
                    >
                      <td className="py-2 pr-3 font-mono">
                        <Link
                          href={`/admin/agent-invocations/${String(inv.id)}`}
                          className="underline hover:no-underline"
                        >
                          invocation#{String(inv.id)}
                        </Link>
                      </td>
                      <td className="py-2 pr-3 font-mono">{inv.agentId}</td>
                      <td className="py-2 pr-3 font-mono text-[10px]">{inv.model}</td>
                      <td className="py-2 pr-3 font-mono">
                        {inv.inputTokens.toLocaleString()} / {inv.outputTokens.toLocaleString()}
                      </td>
                      <td className="py-2 pr-3 font-mono">{cost}</td>
                      <td className="py-2 pr-3 font-mono text-[10px] text-muted-foreground">
                        {formatDateTime(inv.startedAt)} → {formatDateTime(inv.completedAt)}
                      </td>
                      <td className="py-2 pr-3 text-red-700">
                        {inv.errorMessage ? inv.errorMessage : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Small components / helpers
// ---------------------------------------------------------------------------

function Field({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  const valueClass = mono ? 'font-mono' : '';
  return (
    <div>
      <div className="text-xs text-muted-foreground uppercase tracking-wide">{label}</div>
      <div className={`mt-0.5 ${valueClass} break-all`}>{value}</div>
    </div>
  );
}

function StatusBadge({ status }: { status: ChatSessionStatus }) {
  const color = status === 'active' ? 'bg-green-100 text-green-800' : 'bg-muted text-foreground';
  return (
    <span className={`inline-block px-2 py-0.5 rounded font-mono text-[10px] ${color}`}>
      {status}
    </span>
  );
}
