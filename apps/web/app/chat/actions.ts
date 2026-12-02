/**
 * apps/web/app/chat/actions.ts
 *
 * Server Actions for the orchestrator chat surface.
 *
 * The chassis chat loop is deliberately simple:
 *   1. Persist the user turn (idempotency-keyed against submit retries).
 *   2. Invoke the ORCHESTRATOR agent (DevJock transport; the agent's
 *      prompt + tools live in the DevJock console, resolved via
 *      DEVJOCK_ORCHESTRATOR_AGENT_ID). The DevJock chat thread is resumed
 *      via chat_sessions.devjock_chat_id so the agent keeps conversational
 *      memory across turns.
 *   3. Record the invocation to agent_invocations (cost/latency ledger).
 *   4. Persist the assistant turn.
 *   5. Auto-title the session on its first turn via the shared
 *      resolveSessionTitleIfDefault seam.
 *
 * Dormancy: with DevJock disabled OR the orchestrator agent id unset, the
 * assistant turn is a stub explaining the orchestrator is not yet
 * configured — the surface stays usable end-to-end.
 */

'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import * as Sentry from '@sentry/nextjs';

import { db, and, eq, chatSessions, chatMessages, insertAgentInvocation } from '@client/db';
import {
  CEILING_STOP_USER_MESSAGE,
  getAgentProvider,
  ledgeredAgentCall,
  loadSpendCeilingsConfig,
  logger,
  resolveAgentCeiling,
  resolveSessionTitleIfDefault,
  sanitizeSessionTitle,
  SESSION_TITLE_PLACEHOLDER,
} from '@client/shared';

import { auditLog } from '@/lib/audit-log';
import {
  resolveOrchestratorForUser,
  type ResolvedOrchestrator,
} from '@/lib/chat/resolve-orchestrator';
import { wrapMessageWithPortalContext } from '@/lib/chat/portal-context';
import { requireChatUser } from '@/lib/chat/require-chat-user';

/** Resolve the chat user's id (auth-gated, and 404s when chat is off for their role). */
async function requireUserId(): Promise<number> {
  const user = await requireChatUser('/chat');
  return user.id;
}

// Orchestrator identity is resolved PER USER: the user's type (when it has
// its own agent) wins, else the portal default. See
// @/lib/chat/resolve-orchestrator (the [CLIENT] default identity lives there).

const ORCHESTRATOR_STUB_REPLY =
  'The orchestrator agent is not configured yet (DEVJOCK_ORCHESTRATOR_AGENT_ID unset). ' +
  'Your message was saved — once the agent is provisioned, new messages will get live responses.';

/** The portal-wide AI switch is off (AI_PROVIDER, packages/shared/src/ai-provider.ts). */
const AI_DISABLED_REPLY =
  'AI is not enabled for this portal, so there is no assistant to answer. Your message was ' +
  'saved. An administrator can enable it (AI_PROVIDER=devjock with the portal’s DevJock login).';

/**
 * The user's type exists but cannot scope them yet (inactive, or no agent
 * assigned). We deliberately do NOT fall back to the portal-default agent
 * here: that agent carries every registered tool, so falling back would
 * grant MORE access to a user an admin was in the middle of scoping down.
 * Refuse instead, and name the fix.
 */
function typeUnconfiguredReply(typeLabel: string | undefined): string {
  const label = typeLabel ? `“${typeLabel}”` : 'your user type';
  return (
    `Your user type (${label}) does not have an orchestrator assigned yet, so ` +
    'there is no agent scoped to your role to answer. Your message was saved. ' +
    'An admin can assign one at /admin/user-types — chat will work as soon as ' +
    'they do.'
  );
}

/** The type lookup failed, so we cannot tell which agent this user may use. */
const ROUTING_UNAVAILABLE_REPLY =
  'Chat could not confirm which assistant your account is allowed to use, so ' +
  'it did not answer. Your message was saved — please try again in a minute.';

/* --------------------------------------------------------------------- *
 *  Session creation                                                      *
 * --------------------------------------------------------------------- */

export async function createChatSession(): Promise<void> {
  const userId = await requireUserId();
  const now = new Date();

  // drizzle-orm/mysql2 returns the raw mysql2 result tuple
  // `[ResultSetHeader, FieldPacket[]]`; the header carries `insertId`.
  const result = (await db.insert(chatSessions).values({
    name: SESSION_TITLE_PLACEHOLDER,
    ownerUserId: userId,
    sessionType: 'signed_in',
    status: 'active',
    lastMessageAt: now,
    createdAt: now,
    updatedAt: now,
  })) as unknown as [{ insertId?: number }, unknown];

  const insertId = result[0]?.insertId;
  if (!insertId) {
    throw new Error('Failed to create chat session');
  }

  revalidatePath('/chat');
  redirect(`/chat/${insertId}`);
}

/* --------------------------------------------------------------------- *
 *  Send a message (the orchestrator turn)                                *
 * --------------------------------------------------------------------- */

/**
 * Append a user message to a session, invoke the orchestrator (or fall
 * back to a stub if it is dormant), and persist the assistant turn with an
 * agent_invocations cost ledger row.
 */
export async function sendMessage(formData: FormData): Promise<void> {
  const userId = await requireUserId();

  const sessionIdRaw = formData.get('sessionId');
  const contentRaw = formData.get('content');
  const idempotencyKeyRaw = formData.get('idempotencyKey');

  const sessionId = typeof sessionIdRaw === 'string' ? Number(sessionIdRaw) : NaN;
  const content = typeof contentRaw === 'string' ? contentRaw.trim() : '';
  const idempotencyKey =
    typeof idempotencyKeyRaw === 'string' && idempotencyKeyRaw.trim() !== ''
      ? idempotencyKeyRaw.trim().slice(0, 64)
      : null;

  if (!Number.isFinite(sessionId)) throw new Error('Missing sessionId');
  if (content.length === 0) return; // empty submit — silently no-op

  // Ownership gate.
  const sessionRows = await db
    .select({
      id: chatSessions.id,
      name: chatSessions.name,
      devjockChatId: chatSessions.devjockChatId,
    })
    .from(chatSessions)
    .where(
      and(
        eq(chatSessions.id, sessionId),
        eq(chatSessions.ownerUserId, userId),
        eq(chatSessions.status, 'active')
      )
    )
    .limit(1);
  const session = sessionRows[0];
  if (!session) throw new Error('Chat session not found');

  const now = new Date();

  // Retry-safe user-turn insert: an existing (session, idempotencyKey) row
  // means a prior attempt already persisted this submit — no second
  // orchestrator invocation.
  if (idempotencyKey) {
    const dupes = await db
      .select({ id: chatMessages.id })
      .from(chatMessages)
      .innerJoin(chatSessions, eq(chatMessages.chatSessionId, chatSessions.id))
      .where(
        and(
          eq(chatMessages.chatSessionId, sessionId),
          eq(chatSessions.ownerUserId, userId),
          eq(chatMessages.idempotencyKey, idempotencyKey)
        )
      )
      .limit(1);
    if (dupes[0]) {
      revalidatePath(`/chat/${sessionId}`);
      return;
    }
  }

  await db.insert(chatMessages).values({
    chatSessionId: sessionId,
    role: 'user',
    contentMarkdown: content,
    idempotencyKey,
    createdAt: now,
  });

  // Orchestrator turn — routed by the sender's user type (portal default
  // when untyped / type inactive / type has no agent of its own).
  const orchestrator = await resolveOrchestratorForUser(userId);
  const outcome = await invokeOrchestrator({
    sessionId,
    userId,
    devjockChatId: session.devjockChatId,
    userMessage: content,
    orchestrator,
  });

  await db.insert(chatMessages).values({
    chatSessionId: sessionId,
    role: 'assistant',
    contentMarkdown: outcome.text,
    agentInvocationId: outcome.agentInvocationId,
    createdAt: new Date(),
  });

  // Persist the DevJock thread id on first live turn so subsequent turns
  // resume the SAME agent-side conversation.
  if (outcome.devjockChatId && outcome.devjockChatId !== session.devjockChatId) {
    await db
      .update(chatSessions)
      .set({ devjockChatId: outcome.devjockChatId, updatedAt: new Date() })
      .where(eq(chatSessions.id, sessionId));
  }

  await db
    .update(chatSessions)
    .set({ lastMessageAt: new Date(), updatedAt: new Date() })
    .where(eq(chatSessions.id, sessionId));

  // First-turn auto-title (never throws; null = leave as-is).
  try {
    const title = await resolveSessionTitleIfDefault(
      session.name,
      SESSION_TITLE_PLACEHOLDER,
      content
    );
    if (title) {
      await db
        .update(chatSessions)
        .set({ name: title.slice(0, 200), updatedAt: new Date() })
        .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.name, session.name)));
    }
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'chat.session_title' }, extra: { sessionId } });
  }

  revalidatePath(`/chat/${sessionId}`);
}

/* --------------------------------------------------------------------- *
 *  Rename                                                                *
 * --------------------------------------------------------------------- */

export interface RenameChatSessionResult {
  ok: boolean;
  /** The persisted (sanitized) name on success — lets the UI reflect sanitization. */
  name?: string;
  error?: string;
}

/**
 * Manual rename. A manual rename naturally PINS the title against future
 * auto-retitle: the title seam only titles while `name === <creation
 * default>`, so once the name diverges a later first turn never overwrites
 * it. Idempotent + never-throws.
 */
export async function renameChatSessionAction(
  _prev: RenameChatSessionResult | null,
  formData: FormData
): Promise<RenameChatSessionResult> {
  const userId = await requireUserId();

  const sessionIdRaw = formData.get('sessionId');
  const sessionId = typeof sessionIdRaw === 'string' ? Number(sessionIdRaw) : NaN;
  if (!Number.isFinite(sessionId)) {
    return { ok: false, error: 'Invalid session.' };
  }

  const rawName = formData.get('name');
  const desired = typeof rawName === 'string' ? rawName : '';

  // The single security boundary — same sanitizer as the AI-title path.
  const sanitized = sanitizeSessionTitle(desired);
  if (!sanitized) {
    return { ok: false, error: 'Enter a title with at least one visible character.' };
  }

  try {
    // Ownership gate: confirm the caller owns this session before writing.
    const owned = await db
      .select({ id: chatSessions.id })
      .from(chatSessions)
      .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.ownerUserId, userId)))
      .limit(1);
    if (!owned[0]) {
      return { ok: false, error: 'Chat session not found.' };
    }

    // Owner-scoped write (defense-in-depth — the predicate is re-asserted).
    await db
      .update(chatSessions)
      .set({ name: sanitized.slice(0, 200), updatedAt: new Date() })
      .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.ownerUserId, userId)));
  } catch (err) {
    Sentry.captureException(err, {
      tags: { area: 'chat.rename_session' },
      extra: { sessionId },
    });
    return { ok: false, error: 'Could not rename the chat. Please try again.' };
  }

  revalidatePath(`/chat/${sessionId}`);
  revalidatePath('/chat');
  return { ok: true, name: sanitized };
}

/* --------------------------------------------------------------------- *
 *  Structured-block actions                                              *
 * --------------------------------------------------------------------- */

/**
 * Handler for button-group action clicks in a structured assistant payload.
 * The chassis treats a click as a user turn whose content is the action id
 * — the orchestrator sees the choice in-context and responds. (Client
 * builds may replace this with richer per-action wiring.)
 */
export async function handleStructuredAction(formData: FormData): Promise<void> {
  const sessionIdRaw = formData.get('sessionId');
  const actionId = formData.get('actionId');
  if (typeof sessionIdRaw !== 'string' || typeof actionId !== 'string' || actionId === '') {
    return;
  }
  const forward = new FormData();
  forward.set('sessionId', sessionIdRaw);
  forward.set('content', actionId);
  await sendMessage(forward);
}

/* --------------------------------------------------------------------- *
 *  Orchestrator invocation                                               *
 * --------------------------------------------------------------------- */

interface OrchestratorOutcome {
  text: string;
  agentInvocationId: number | null;
  /** DevJock thread id to persist for resume (null on stub/error paths). */
  devjockChatId: string | null;
}

/**
 * Invoke the orchestrator via DevJock and persist a single
 * agent_invocations row. On failure, write a row with errorMessage
 * populated AND return a friendly fallback response so the chat surface
 * stays usable.
 */
async function invokeOrchestrator(opts: {
  sessionId: number;
  /** The session's signed-in owner — bound into this turn's tool capability. */
  userId: number;
  devjockChatId: string | null;
  userMessage: string;
  orchestrator: ResolvedOrchestrator;
}): Promise<OrchestratorOutcome> {
  const { sessionId, userId, devjockChatId, userMessage, orchestrator } = opts;

  const agentId = orchestrator.agentId;

  // The user's type cannot scope them yet — refuse rather than fall back to
  // the unrestricted portal default. Distinct from the dormant path below:
  // this is a per-type misconfiguration an admin can fix in one click, not
  // a platform-wide outage.
  if (orchestrator.source === 'type_unconfigured') {
    logger.warn('chat.orchestrator.type_unconfigured', {
      sessionId,
      typeSlug: orchestrator.slug,
    });
    return {
      text: typeUnconfiguredReply(orchestrator.typeLabel),
      agentInvocationId: null,
      devjockChatId: null,
    };
  }

  if (orchestrator.source === 'routing_unavailable') {
    logger.warn('chat.orchestrator.routing_unavailable', { sessionId });
    return { text: ROUTING_UNAVAILABLE_REPLY, agentInvocationId: null, devjockChatId: null };
  }

  // The portal-wide AI switch: off (the default) means no provider runs.
  const provider = getAgentProvider();
  if (!provider.isConfigured()) {
    logger.info('chat.orchestrator.ai_disabled', {
      sessionId,
      provider: provider.name,
      routingSource: orchestrator.source,
    });
    return { text: AI_DISABLED_REPLY, agentInvocationId: null, devjockChatId: null };
  }
  if (!agentId) {
    logger.info('chat.orchestrator.dormant', { sessionId, routingSource: orchestrator.source });
    return { text: ORCHESTRATOR_STUB_REPLY, agentInvocationId: null, devjockChatId: null };
  }

  // The agent's spend ceiling (config → env → builtin default; there is
  // ALWAYS a hard cap). ledgeredAgentCall applies its timeout, checks the
  // real cost after the call, withholds a hard-exceeded reply, and writes
  // the agent_invocations row in every case.
  const outcome = await ledgeredAgentCall({
    provider,
    agentId,
    agentSlug: orchestrator.slug,
    agentName: orchestrator.name,
    parent: { kind: 'chat_session', chatSessionId: sessionId },
    message: wrapMessageWithPortalContext({ chatSessionId: sessionId, userId }, userMessage),
    conversationId: devjockChatId,
    title: `client-portal chat session ${sessionId}`,
    ceiling: resolveAgentCeiling(orchestrator.slug, loadSpendCeilingsConfig()),
    writeLedgerRow: insertAgentInvocation,
    onLedgerError: (err) =>
      Sentry.captureException(err, {
        tags: { area: 'chat.agent_invocation_ledger' },
        extra: { sessionId },
      }),
  });

  if (outcome.kind === 'dormant') {
    return { text: AI_DISABLED_REPLY, agentInvocationId: null, devjockChatId: null };
  }

  if (outcome.kind === 'error') {
    Sentry.captureException(outcome.error, {
      tags: { area: 'chat.orchestrator' },
      extra: { sessionId, agentId },
    });
    return {
      text: 'Something went wrong reaching the orchestrator. Your message was saved — please try again in a moment.',
      agentInvocationId: outcome.invocationId,
      devjockChatId: null,
    };
  }

  const { reply, ceiling } = outcome;

  if (outcome.kind === 'ceiling_exceeded') {
    // The spend happened (cost is only known after the call), but the reply
    // is withheld and no downstream work runs on it.
    logger.error('devjock.ceiling_exceeded', {
      sessionId,
      agentSlug: orchestrator.slug,
      cost_usd: reply.costUsd,
      hard_cap_usd: ceiling.hardCapUsd,
      ceiling_source: ceiling.source,
      usage_source: reply.usageSource,
    });
    await auditLog({
      actionType: 'devjock.ceiling_exceeded',
      targetType: 'agent_invocations',
      targetId: outcome.invocationId ?? undefined,
      payload: {
        chatSessionId: sessionId,
        agentSlug: orchestrator.slug,
        costUsd: reply.costUsd,
        hardCapUsd: ceiling.hardCapUsd,
        ceilingSource: ceiling.source,
        usageSource: reply.usageSource,
      },
      auditReason: `Spend ceiling stopped an orchestrator run (agent ${orchestrator.slug}): cost exceeded the hard per-invocation cap.`,
    });
    // The DevJock thread id still persists — resuming the conversation
    // later does not re-spend; only THIS run's output is withheld.
    return {
      text: CEILING_STOP_USER_MESSAGE,
      agentInvocationId: outcome.invocationId,
      devjockChatId: reply.conversationId,
    };
  }

  if (outcome.verdict === 'soft_warn') {
    logger.warn('devjock.ceiling_soft_warn', {
      sessionId,
      agentSlug: orchestrator.slug,
      cost_usd: reply.costUsd,
      soft_warn_usd: ceiling.softWarnUsd,
      hard_cap_usd: ceiling.hardCapUsd,
      ceiling_source: ceiling.source,
    });
    await auditLog({
      actionType: 'devjock.ceiling_soft_warn',
      targetType: 'agent_invocations',
      payload: {
        chatSessionId: sessionId,
        agentSlug: orchestrator.slug,
        costUsd: reply.costUsd,
        softWarnUsd: ceiling.softWarnUsd,
        hardCapUsd: ceiling.hardCapUsd,
        ceilingSource: ceiling.source,
      },
      auditReason: `Orchestrator run crossed its soft spend threshold (agent ${orchestrator.slug}); run proceeded.`,
    });
  }

  return {
    text: reply.text,
    agentInvocationId: outcome.invocationId,
    devjockChatId: reply.conversationId,
  };
}
