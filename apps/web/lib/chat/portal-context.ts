/**
 * apps/web/lib/chat/portal-context.ts
 *
 * R5 — the portal-context header: one machine-readable line the chat loop
 * prepends to every message it forwards to the orchestrator, carrying the
 * turn's chat capability (lib/mcp/turn-capability.ts) for identity-scoped
 * tools (get_my_usage / get_my_requests / propose_revision …). A fresh
 * capability is minted per turn, so the agent only ever holds one for the
 * user whose turn it is serving.
 *
 * Deliberately minimal — a single line, not a context blob. The RAW user
 * message is what gets persisted to chat_messages; only the DevJock
 * transport call carries the header.
 *
 * Pinned format: changing this line breaks the tool descriptions in
 * lib/mcp/manifest.ts — update both together.
 */

import { type ChatTurnIdentity, mintChatTurnCapability } from '@/lib/mcp/turn-capability';

/** The exact header line for one capability. */
export function buildPortalContextHeader(capability: string): string {
  return `[portal-context] chat_capability=${capability}`;
}

/** Prepend a freshly minted header for this turn to an outbound orchestrator message. */
export function wrapMessageWithPortalContext(turn: ChatTurnIdentity, userMessage: string): string {
  return `${buildPortalContextHeader(mintChatTurnCapability(turn))}\n\n${userMessage}`;
}
