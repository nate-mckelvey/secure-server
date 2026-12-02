/**
 * apps/web/lib/chat/resolve-orchestrator.ts
 *
 * Resolve WHICH orchestrator agent a user's /chat turn goes to.
 *
 * A user type's agent — its prompt stack and its ATTACHED TOOLS — is the
 * access boundary for that type. Accounting talks to the accounting
 * orchestrator, Operations to the ops one, and neither can reach a tool its
 * agent was not given.
 *
 * Routing order:
 *   1. ACTIVE type carrying a devjock_agent_id → that agent.
 *   2. UNTYPED user → the portal-default orchestrator
 *      (DEVJOCK_ORCHESTRATOR_AGENT_ID). This is the intended default
 *      experience, not a constraint being bypassed.
 *   3. Typed user whose type is INACTIVE or carries NO agent id →
 *      'type_unconfigured': routed NOWHERE, and chat refuses with an
 *      admin-actionable message.
 *   4. The type lookup itself FAILS → 'routing_unavailable': routed
 *      NOWHERE, and chat refuses with a try-again message.
 *
 * Case 3 used to fall through to the portal default, which was backwards:
 * the portal default is the MOST capable agent (every registered tool), so
 * a half-configured constraint silently granted MORE access than intended,
 * exactly to the users an admin had just tried to scope down. Failing
 * closed keeps "assign a type" from ever being an escalation, and the
 * misconfiguration is surfaced on /admin/user-types.
 *
 * Case 4 used to degrade to the portal default for the same wrong reason:
 * when we cannot read the user's type we do not know they are untyped, so a
 * DB blip must not hand a scoped user the unrestricted agent.
 *
 * The returned slug/name feed the agent_invocations ledger so per-type
 * usage stays distinguishable in /admin/agent-invocations.
 */

import 'server-only';

import { db, eq, userTypes, users } from '@client/db';
import { logger, resolveDevjockAgentIdFromEnv } from '@client/shared';

/** [CLIENT] Portal-default orchestrator identity. */
export const DEFAULT_ORCHESTRATOR_SLUG = 'client-orchestrator';
export const DEFAULT_ORCHESTRATOR_NAME = 'Client Portal Orchestrator';
export const ORCHESTRATOR_AGENT_ID_ENV = 'DEVJOCK_ORCHESTRATOR_AGENT_ID';

export interface ResolvedOrchestrator {
  /** DevJock agent id to invoke; null = nothing to invoke (see source). */
  agentId: number | null;
  /** Ledger slug (agent_invocations.agentId). */
  slug: string;
  /** Ledger display name (agent_invocations.agentName). */
  name: string;
  /**
   * 'user_type'        — routed to the type's own agent (the constrained path).
   * 'portal_default'   — untyped user on the portal-default agent.
   * 'type_unconfigured' — the user HAS a type, but it is inactive or has no
   *                      agent. Deliberately routed nowhere; chat refuses.
   * 'routing_unavailable' — the type lookup failed, so we cannot tell which
   *                      agent is allowed. Routed nowhere; chat refuses.
   */
  source: 'user_type' | 'portal_default' | 'type_unconfigured' | 'routing_unavailable';
  /** Type label, when the user has one — used in the refusal message. */
  typeLabel?: string;
}

export async function resolveOrchestratorForUser(userId: number): Promise<ResolvedOrchestrator> {
  const portalDefault: ResolvedOrchestrator = {
    agentId: resolveDevjockAgentIdFromEnv(ORCHESTRATOR_AGENT_ID_ENV),
    slug: DEFAULT_ORCHESTRATOR_SLUG,
    name: DEFAULT_ORCHESTRATOR_NAME,
    source: 'portal_default',
  };

  try {
    const rows = await db
      .select({
        typeKey: userTypes.typeKey,
        label: userTypes.label,
        devjockAgentId: userTypes.devjockAgentId,
        active: userTypes.active,
      })
      .from(users)
      .innerJoin(userTypes, eq(users.userTypeId, userTypes.id))
      .where(eq(users.id, userId))
      .limit(1);
    const type = rows[0];
    // No row from the inner join = the user has no type at all → the
    // portal default is the intended experience for them.
    if (!type) return portalDefault;

    // The user HAS a type but it cannot constrain them yet. Fail closed
    // rather than handing them the unrestricted portal default.
    if (!type.active || !type.devjockAgentId) {
      return {
        agentId: null,
        slug: `${type.typeKey}-orchestrator`,
        name: `${type.label} Orchestrator`,
        source: 'type_unconfigured',
        typeLabel: type.label,
      };
    }

    return {
      agentId: type.devjockAgentId,
      slug: `${type.typeKey}-orchestrator`,
      name: `${type.label} Orchestrator`,
      source: 'user_type',
      typeLabel: type.label,
    };
  } catch (err) {
    // Never throw into the chat surface, but never guess either: an unread
    // type is not proof the user is untyped.
    logger.warn('chat.orchestrator.type_resolution_failed', {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      agentId: null,
      slug: DEFAULT_ORCHESTRATOR_SLUG,
      name: DEFAULT_ORCHESTRATOR_NAME,
      source: 'routing_unavailable',
    };
  }
}
