/**
 * apps/web/lib/mcp/turn-capability.ts
 *
 * Identity for the DevJock tool callback (/api/mcp). The shared bearer only
 * proves "this is DevJock"; it says nothing about WHICH portal user a tool
 * call acts for. Trusting a chat_session_id the model passes back would let
 * a prompt-injected agent name any session it likes.
 *
 * Instead the chat loop mints, per turn, an HMAC capability (keyed by
 * AUTH_SECRET) over the chat session, its signed-in owner and a short
 * expiry, and hands it to the agent in the [portal-context] line
 * (lib/chat/portal-context.ts). Identity-scoped tools accept only that
 * capability. An agent can act for the user whose turn it is serving, for
 * as long as that turn lasts — nothing else.
 *
 * Pure (node:crypto only).
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export const CHAT_TURN_CAPABILITY_TTL_MS = 15 * 60_000;

const PREFIX = 'pct1';

export interface ChatTurnIdentity {
  chatSessionId: number;
  userId: number;
}

function sign(body: string, secret: string | undefined): string {
  if (!secret) throw new Error('AUTH_SECRET is required to mint or verify a chat turn capability');
  return createHmac('sha256', `mcp-turn:${secret}`).update(body).digest('base64url');
}

export function mintChatTurnCapability(
  identity: ChatTurnIdentity,
  opts: { now?: number; secret?: string } = {}
): string {
  const expiresAt = (opts.now ?? Date.now()) + CHAT_TURN_CAPABILITY_TTL_MS;
  const body = `${PREFIX}.${identity.chatSessionId}.${identity.userId}.${expiresAt}`;
  return `${body}.${sign(body, opts.secret ?? process.env.AUTH_SECRET)}`;
}

/** The identity an unexpired, genuine capability carries; null otherwise. Never throws. */
export function verifyChatTurnCapability(
  raw: unknown,
  opts: { now?: number; secret?: string } = {}
): ChatTurnIdentity | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split('.');
  if (parts.length !== 5 || parts[0] !== PREFIX) return null;
  const [, sessionRaw, userRaw, expiresRaw, mac] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  const chatSessionId = Number(sessionRaw);
  const userId = Number(userRaw);
  const expiresAt = Number(expiresRaw);
  if (!Number.isSafeInteger(chatSessionId) || chatSessionId <= 0) return null;
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;
  if (!Number.isFinite(expiresAt) || expiresAt < (opts.now ?? Date.now())) return null;
  try {
    const expected = Buffer.from(
      sign(
        `${PREFIX}.${sessionRaw}.${userRaw}.${expiresRaw}`,
        opts.secret ?? process.env.AUTH_SECRET
      )
    );
    const given = Buffer.from(mac);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  } catch {
    return null;
  }
  return { chatSessionId, userId };
}
