/**
 * apps/web/lib/chat/chat-access.ts
 *
 * Who may open /chat (the Orchestrator). Two switches, both required:
 *
 *   1. The portal-wide AI switch (AI_PROVIDER, packages/shared/src/ai-provider.ts).
 *      While AI is off, chat does not exist for anyone: no nav link, and
 *      every /chat route is a 404.
 *   2. The roles allowed once AI is on, configured per client in
 *      client.config.json:
 *
 *   "chat": { "enabledForRoles": ["founder"] }
 *
 * Chat is opt-in per role. Staff who only run their workflows do not get
 * the chat window — the orchestrator is a broad, conversational path into
 * every tool its agent holds, and the portal has not granted that to them.
 *
 * A missing, unreadable, or malformed block resolves to founders only, so a
 * config mistake can only ever narrow access, never widen it. An explicit
 * empty list turns chat off for everyone.
 *
 * Cached for the process lifetime — the file ships with the deploy, so a
 * change is a restart (same contract as spendCeilings).
 */

import 'server-only';

import { isAiEnabled, logger, readClientConfigSection } from '@client/shared';

export const DEFAULT_CHAT_ROLES: readonly string[] = ['founder'];

export interface ChatAccessConfig {
  enabledForRoles: ReadonlySet<string>;
  errors: string[];
}

function fallback(error: string): ChatAccessConfig {
  return { enabledForRoles: new Set(DEFAULT_CHAT_ROLES), errors: [error] };
}

/** Parse a raw client.config.json object's chat block. Never throws. */
export function parseChatAccessConfig(raw: unknown): ChatAccessConfig {
  return parseChatSection((raw as { chat?: unknown } | null)?.chat);
}

function parseChatSection(chat: unknown): ChatAccessConfig {
  if (chat === undefined) return fallback('chat block missing — founders only');
  const roles = (chat as { enabledForRoles?: unknown } | null)?.enabledForRoles;
  if (!Array.isArray(roles) || !roles.every((r): r is string => typeof r === 'string')) {
    return fallback('chat.enabledForRoles must be an array of role names — founders only');
  }
  return { enabledForRoles: new Set(roles), errors: [] };
}

export function loadChatAccessConfig(opts?: { configPath?: string }): ChatAccessConfig {
  return readClientConfigSection('chat', {
    parse: (chat) => warnOnFallback(parseChatSection(chat)),
    unavailable: (error) => warnOnFallback(fallback(`${error} — founders only`)),
    configPath: opts?.configPath,
  });
}

function warnOnFallback(config: ChatAccessConfig): ChatAccessConfig {
  if (config.errors.length > 0) {
    logger.warn('chat.access.config_fallback', { errors: config.errors });
  }
  return config;
}

/** Display + gate predicate: may this role use /chat right now? */
export function isChatEnabledForRole(role: string): boolean {
  return isAiEnabled() && loadChatAccessConfig().enabledForRoles.has(role);
}
