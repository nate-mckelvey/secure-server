/**
 * apps/web/lib/admin/load-agent-invocation-detail.ts
 *
 * S81 — Server-side loader for the /admin/agent-invocations/[invocationId]
 * detail view. Loads a single invocation by id + resolves the canonical
 * parent FK label + applies the 100KB output_text display-truncation
 * guardrail.
 *
 * Why direct SELECT instead of a schema-adjacent helper:
 *   agent_invocations is append-only-by-worker. No canonical read helper
 *   exists (the table is consumed by S63/S67 worker writers + S71 margin
 *   aggregations + S72 output_text getters by-context, but none of those
 *   look up by id). Admin loader queries directly via adminScopedQuery
 *   (matches S80 brand-os-report detail pattern when the canonical helper
 *   signature doesn't fit).
 *
 * Parent context hydration:
 *   Uses the resolveParentRef priority order from the list loader (single
 *   source of truth for FK precedence). Resolves to the parent's display
 *   label + admin drilldown URL when one exists.
 *
 * output_text 100KB truncation guardrail (Q2 pre-commit):
 *   agent_invocations.output_text is LONGTEXT (4GB capable; writers
 *   defensively cap it — ~1MB — at write time).
 *   Display truncates at 100KB with a "...truncated; SELECT output_text
 *   FROM agent_invocations WHERE id = ? for full text" notice. Browser-
 *   rendering a 1MB pre-block on every page load is wasteful; the
 *   collapsed <details> + truncation makes detail page load predictable.
 *
 * Returns null when the invocationId doesn't exist — the page maps null
 * to `notFound()` per the canonical admin detail-page pattern.
 */

import { db, agentInvocations, chatSessions, users, eq, type AgentInvocation } from '@client/db';
import { adminScopedQuery } from '@client/shared';

import {
  resolveParentRef,
  deriveInvocationOutcome,
  type InvocationParentLabel,
  type InvocationOutcome,
} from './load-agent-invocations-overview';

/** Maximum char count rendered inline in the detail page output_text section. */
export const OUTPUT_TEXT_DISPLAY_MAX_CHARS = 100_000;

export interface AgentInvocationDetail {
  invocation: AgentInvocation;
  parent: InvocationParentLabel;
  outcome: InvocationOutcome;
  durationMs: number | null;
  /** output_text after defense-in-depth display-truncation. Null when row's outputText is null. */
  outputTextDisplay: string | null;
  /** True when outputTextDisplay represents a truncated subset of the underlying outputText. */
  outputTextTruncated: boolean;
  /** Original length in chars; helps the page show "X chars (Y truncated)". */
  outputTextOriginalLength: number;
}

export async function loadAgentInvocationDetail(
  invocationId: number
): Promise<AgentInvocationDetail | null> {
  const rows = await adminScopedQuery('admin.agent_invocations.detail.load_row', async () =>
    db.select().from(agentInvocations).where(eq(agentInvocations.id, invocationId)).limit(1)
  );
  const invocation = rows[0];
  if (!invocation) return null;

  const parent = await hydrateParentLabel(invocation);

  const outcome = deriveInvocationOutcome(invocation);
  const durationMs =
    invocation.completedAt && invocation.startedAt
      ? invocation.completedAt.getTime() - invocation.startedAt.getTime()
      : null;

  const outputText = invocation.outputText ?? null;
  const outputTextOriginalLength = outputText?.length ?? 0;
  const truncated = outputText !== null && outputText.length > OUTPUT_TEXT_DISPLAY_MAX_CHARS;
  const outputTextDisplay =
    outputText === null
      ? null
      : truncated
        ? outputText.slice(0, OUTPUT_TEXT_DISPLAY_MAX_CHARS)
        : outputText;

  return {
    invocation,
    parent,
    outcome,
    durationMs,
    outputTextDisplay,
    outputTextTruncated: truncated,
    outputTextOriginalLength,
  };
}

// ---------------------------------------------------------------------------
// Parent label hydration (single-row variant of the list loader's batch path)
// ---------------------------------------------------------------------------

async function hydrateParentLabel(invocation: AgentInvocation): Promise<InvocationParentLabel> {
  const resolved = resolveParentRef(invocation);
  if (!resolved) {
    return { display: '(orphaned)', parentType: null, parentId: null, drilldownUrl: null };
  }

  switch (resolved.parentType) {
    case 'chat_session': {
      const rows = await adminScopedQuery(
        'admin.agent_invocations.detail.hydrate_chat_session',
        async () =>
          db
            .select({ id: chatSessions.id, name: chatSessions.name })
            .from(chatSessions)
            .where(eq(chatSessions.id, resolved.parentId))
            .limit(1)
      );
      const row = rows[0];
      return {
        display: row
          ? `chat_session#${resolved.parentId} (${row.name})`
          : `chat_session#${resolved.parentId}`,
        parentType: 'chat_session',
        parentId: resolved.parentId,
        drilldownUrl: `/admin/chat-sessions/${resolved.parentId}`,
      };
    }
    case 'user': {
      const rows = await adminScopedQuery('admin.agent_invocations.detail.hydrate_user', async () =>
        db
          .select({ id: users.id, email: users.email, name: users.name })
          .from(users)
          .where(eq(users.id, resolved.parentId))
          .limit(1)
      );
      const row = rows[0];
      const display = row
        ? `user#${resolved.parentId} (${row.email ?? row.name ?? `id=${row.id}`})`
        : `user#${resolved.parentId}`;
      return {
        display,
        parentType: 'user',
        parentId: resolved.parentId,
        drilldownUrl: `/admin/users/${resolved.parentId}`,
      };
    }
  }
}
