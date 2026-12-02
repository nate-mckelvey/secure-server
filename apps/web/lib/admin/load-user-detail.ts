/**
 * apps/web/lib/admin/load-user-detail.ts
 *
 * S84 — Server-side loader for the /admin/users/[userId] detail view.
 * Loads a single user by id + hydrates 2 FK-linked sub-tables:
 *   - chat_sessions (via ownerUserId)
 *   - agent_invocations (via userId)
 *
 * Per Q3 sign-off (post-recon revision): NO service_orders sub-table —
 * users table has no tenantId FK, and service_orders is polymorphic
 * (target_type in 'client' | 'prospect_session', NOT user-attributed). The
 * pre-commit's "users.tenant_id → service_orders.tenant_id JOIN" path
 * doesn't exist in the schema; semantically-weak inferred JOINs deferred.
 *
 * Returns null when the userId doesn't exist — the page maps null to
 * notFound() per the canonical admin detail-page pattern.
 */

import {
  db,
  agentInvocations,
  auditLog,
  chatSessions,
  like,
  users,
  and,
  eq,
  or,
  desc,
  type AgentInvocation,
  type ChatSession,
  type User,
} from '@client/db';
import { adminScopedQuery } from '@client/shared';

/**
 * S91 — Summary of the most recent GDPR-erasure orchestrator job for a
 * user (if any). Hydrated by loadMostRecentGdprEraseJob from a single
 * audit_log query that returns all `orchestrator.gdpr_erasure.*` rows
 * for this user. Clone of the S90 loadMostRecentCascadeJob shape.
 */
export type GdprEraseJobStatus = 'running' | 'completed' | 'failed';

export interface GdprEraseJobSummary {
  idempotencyKey: string;
  jobId: string | null;
  startedAt: Date;
  lastEventAt: Date;
  status: GdprEraseJobStatus;
  totalSteps: number;
  stepsCompleted: number;
  attemptsObserved: number;
  lastEventLabel: string;
  /** GDPR/CCPA basis recorded by admin at request time. */
  requestSource: string | null;
}

/**
 * S93 — Summary of one historical admin-initiated force-reauthentication
 * event recorded for a user. The detail page renders up to 5 of these as
 * an audit trail beside the new ForceReauthActionsSection. Sourced from
 * audit_log rows of actionType='admin.user.force_reauth.initiated'.
 *
 * DEFENSE-IN-DEPTH: includes userEmail (auditor-required for the security
 * forensic trail) and requestSource + requestReference; does NOT expose
 * the actor's name, role, or any token-shaped data.
 */
export interface ForceReauthEvent {
  auditLogId: number;
  occurredAt: Date;
  requestedByUserId: number | null;
  previousBumpedAt: string | null;
  newBumpedAt: string | null;
  requestSource: string | null;
  requestReference: string | null;
}

/**
 * S100 — Summary of one historical admin-initiated force-disable-2FA event.
 * The detail page renders up to 5 of these as an audit trail beside the new
 * ForceDisable2faActionsSection. Sourced from audit_log rows of
 * actionType='admin.user.force_disable_2fa.completed' (the .started row is
 * skipped here — the .completed row's existence implies the action succeeded
 * end-to-end; .started without matching .completed indicates mid-action
 * failure and surfaces via Sentry instead).
 */
export interface ForceDisable2faEvent {
  auditLogId: number;
  occurredAt: Date;
  requestedByUserId: number | null;
  previousTwoFactorEnabledAt: string | null;
  deletedRecoveryCodes: number | null;
  requestSource: string | null;
  requestReference: string | null;
}

export interface UserDetail {
  user: User;
  chatSessions: ChatSession[];
  agentInvocations: AgentInvocation[];
  /** S91 — most recent GDPR-erasure cascade job (if any). */
  mostRecentGdprEraseJob: GdprEraseJobSummary | null;
  /** S93 — up to 5 most recent admin-initiated force-reauth events for this user. */
  recentForceReauthEvents: ForceReauthEvent[];
  /** S100 — up to 5 most recent admin-initiated force-disable-2FA events. */
  recentForceDisable2faEvents: ForceDisable2faEvent[];
}

export async function loadUserDetail(userId: number): Promise<UserDetail | null> {
  const rows = await adminScopedQuery('admin.users.detail.load_row', async () =>
    db.select().from(users).where(eq(users.id, userId)).limit(1)
  );
  const user = rows[0];
  if (!user) return null;

  const [
    linkedChatSessions,
    linkedInvocations,
    mostRecentGdprEraseJob,
    recentForceReauthEvents,
    recentForceDisable2faEvents,
  ] = await Promise.all([
    loadLinkedChatSessions(userId),
    loadLinkedInvocations(userId),
    loadMostRecentGdprEraseJob(userId),
    loadRecentForceReauthEvents(userId),
    loadRecentForceDisable2faEvents(userId),
  ]);

  return {
    user,
    chatSessions: linkedChatSessions,
    agentInvocations: linkedInvocations,
    mostRecentGdprEraseJob,
    recentForceReauthEvents,
    recentForceDisable2faEvents,
  };
}

/**
 * S93 — load up to 5 most recent audit_log rows of actionType
 * 'admin.user.force_reauth.initiated' targeted at this user. The page
 * renders these as an audit trail. Returns [] when none exist.
 */
async function loadRecentForceReauthEvents(userId: number): Promise<ForceReauthEvent[]> {
  const rows = await adminScopedQuery('admin.users.detail.recent_force_reauth_events', async () =>
    db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.targetType, 'user'),
          eq(auditLog.targetId, userId),
          eq(auditLog.actionType, 'admin.user.force_reauth.initiated')
        )
      )
      .orderBy(desc(auditLog.id))
      .limit(5)
  );

  return rows.map((row) => {
    const payload = (row.payloadJson ?? {}) as Record<string, unknown>;
    const requestedByUserId =
      typeof payload.requestedByUserId === 'number'
        ? payload.requestedByUserId
        : row.actorUserId !== null
          ? Number(row.actorUserId)
          : null;
    const previousBumpedAt =
      typeof payload.previousBumpedAt === 'string' ? payload.previousBumpedAt : null;
    const newBumpedAt = typeof payload.newBumpedAt === 'string' ? payload.newBumpedAt : null;
    const requestSource = typeof payload.requestSource === 'string' ? payload.requestSource : null;
    const requestReference =
      typeof payload.requestReference === 'string' ? payload.requestReference : null;
    return {
      auditLogId: Number(row.id),
      occurredAt: row.createdAt,
      requestedByUserId,
      previousBumpedAt,
      newBumpedAt,
      requestSource,
      requestReference,
    };
  });
}

/**
 * S100 — load up to 5 most recent audit_log rows of actionType
 * 'admin.user.force_disable_2fa.completed' targeted at this user. The page
 * renders these as an audit trail. Returns [] when none exist.
 */
async function loadRecentForceDisable2faEvents(userId: number): Promise<ForceDisable2faEvent[]> {
  const rows = await adminScopedQuery(
    'admin.users.detail.recent_force_disable_2fa_events',
    async () =>
      db
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.targetType, 'user'),
            eq(auditLog.targetId, userId),
            eq(auditLog.actionType, 'admin.user.force_disable_2fa.completed')
          )
        )
        .orderBy(desc(auditLog.id))
        .limit(5)
  );

  return rows.map((row) => {
    const payload = (row.payloadJson ?? {}) as Record<string, unknown>;
    const requestedByUserId =
      typeof payload.requestedByUserId === 'number'
        ? payload.requestedByUserId
        : row.actorUserId !== null
          ? Number(row.actorUserId)
          : null;
    const previousTwoFactorEnabledAt =
      typeof payload.previousTwoFactorEnabledAt === 'string'
        ? payload.previousTwoFactorEnabledAt
        : null;
    const deletedRecoveryCodes =
      typeof payload.deletedRecoveryCodes === 'number' ? payload.deletedRecoveryCodes : null;
    const requestSource = typeof payload.requestSource === 'string' ? payload.requestSource : null;
    const requestReference =
      typeof payload.requestReference === 'string' ? payload.requestReference : null;
    return {
      auditLogId: Number(row.id),
      occurredAt: row.createdAt,
      requestedByUserId,
      previousTwoFactorEnabledAt,
      deletedRecoveryCodes,
      requestSource,
      requestReference,
    };
  });
}

/**
 * S91 — clone of S90 loadMostRecentCascadeJob shape with surgical edits for
 * the user target type + gdpr_erasure class.
 */
async function loadMostRecentGdprEraseJob(userId: number): Promise<GdprEraseJobSummary | null> {
  const rows = await adminScopedQuery('admin.users.detail.most_recent_gdpr_erase_job', async () =>
    db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.targetType, 'user'),
          eq(auditLog.targetId, userId),
          or(
            like(auditLog.actionType, 'orchestrator.gdpr_erasure.%'),
            like(auditLog.actionType, 'admin.user.gdpr_erase_with_cascade.%')
          )
        )
      )
      .orderBy(desc(auditLog.id))
      .limit(100)
  );

  if (rows.length === 0) return null;

  type Group = {
    idempotencyKey: string;
    rows: Array<{
      id: number;
      actionType: string;
      createdAt: Date;
      payload: Record<string, unknown>;
    }>;
  };
  const groups = new Map<string, Group>();
  let mostRecentKey: string | null = null;
  let mostRecentRowId = -1;
  for (const row of rows) {
    const payload = (row.payloadJson ?? {}) as Record<string, unknown>;
    const key = typeof payload.idempotencyKey === 'string' ? payload.idempotencyKey : null;
    if (!key) continue;
    const numericRowId = Number(row.id);
    let group = groups.get(key);
    if (!group) {
      group = { idempotencyKey: key, rows: [] };
      groups.set(key, group);
    }
    group.rows.push({
      id: numericRowId,
      actionType: row.actionType,
      createdAt: row.createdAt,
      payload,
    });
    if (numericRowId > mostRecentRowId) {
      mostRecentRowId = numericRowId;
      mostRecentKey = key;
    }
  }

  if (!mostRecentKey) return null;
  const group = groups.get(mostRecentKey)!;
  return summarizeGdprEraseJobGroup(group.idempotencyKey, group.rows);
}

function summarizeGdprEraseJobGroup(
  idempotencyKey: string,
  rows: Array<{ id: number; actionType: string; createdAt: Date; payload: Record<string, unknown> }>
): GdprEraseJobSummary {
  const sorted = [...rows].sort((a, b) => a.id - b.id);

  const startedRow = sorted.find(
    (r) => r.actionType === 'admin.user.gdpr_erase_with_cascade.started'
  );
  const enqueuedRow = sorted.find((r) => r.actionType === 'orchestrator.gdpr_erasure.enqueued');
  const completedRow = sorted.find((r) => r.actionType === 'orchestrator.gdpr_erasure.completed');
  const deadLetterRow = sorted.find(
    (r) => r.actionType === 'orchestrator.gdpr_erasure.dead_letter'
  );
  const lastRow = sorted[sorted.length - 1]!;
  const firstRow = sorted[0]!;

  const okEffects = new Set<string>();
  let attemptsObserved = 1;
  let requestSource: string | null = null;
  for (const r of sorted) {
    const m = /^orchestrator\.gdpr_erasure\.(.+)\.ok$/.exec(r.actionType);
    if (m && m[1]) okEffects.add(m[1]);
    const attemptNumber = r.payload.attemptNumber;
    if (typeof attemptNumber === 'number' && attemptNumber > attemptsObserved) {
      attemptsObserved = attemptNumber;
    }
    if (typeof r.payload.requestSource === 'string' && !requestSource) {
      requestSource = r.payload.requestSource;
    }
  }

  const totalSteps =
    enqueuedRow && typeof enqueuedRow.payload.totalSteps === 'number'
      ? (enqueuedRow.payload.totalSteps as number)
      : 4;

  let status: GdprEraseJobStatus = 'running';
  if (deadLetterRow) status = 'failed';
  else if (completedRow) status = 'completed';

  const jobIdRaw =
    enqueuedRow && typeof enqueuedRow.payload.jobId === 'string' ? enqueuedRow.payload.jobId : null;

  return {
    idempotencyKey,
    jobId: jobIdRaw,
    startedAt: startedRow ? startedRow.createdAt : firstRow.createdAt,
    lastEventAt: lastRow.createdAt,
    status,
    totalSteps,
    stepsCompleted: okEffects.size,
    attemptsObserved,
    lastEventLabel: describeGdprEraseLastEvent(lastRow.actionType),
    requestSource,
  };
}

function describeGdprEraseLastEvent(actionType: string): string {
  if (actionType === 'admin.user.gdpr_erase_with_cascade.started') {
    return 'GDPR-erasure enqueued — worker not yet picked up';
  }
  if (actionType === 'orchestrator.gdpr_erasure.enqueued') return 'cascade enqueued';
  if (actionType === 'orchestrator.gdpr_erasure.completed') return 'cascade completed';
  if (actionType === 'orchestrator.gdpr_erasure.dead_letter') {
    return 'cascade dead-lettered (BullMQ retries exhausted)';
  }
  const okMatch = /^orchestrator\.gdpr_erasure\.(.+)\.ok$/.exec(actionType);
  if (okMatch && okMatch[1]) return `${okMatch[1]} ok`;
  const failedMatch = /^orchestrator\.gdpr_erasure\.(.+)\.failed$/.exec(actionType);
  if (failedMatch && failedMatch[1])
    return `${failedMatch[1]} failed (will retry if attempts remain)`;
  return actionType;
}

async function loadLinkedChatSessions(userId: number): Promise<ChatSession[]> {
  return adminScopedQuery('admin.users.detail.linked_chat_sessions', async () =>
    db
      .select()
      .from(chatSessions)
      .where(eq(chatSessions.ownerUserId, userId))
      .orderBy(desc(chatSessions.lastMessageAt), desc(chatSessions.id))
      .limit(500)
  );
}

async function loadLinkedInvocations(userId: number): Promise<AgentInvocation[]> {
  return adminScopedQuery('admin.users.detail.linked_invocations', async () =>
    db
      .select()
      .from(agentInvocations)
      .where(eq(agentInvocations.userId, userId))
      .orderBy(desc(agentInvocations.startedAt), desc(agentInvocations.id))
      .limit(500)
  );
}
