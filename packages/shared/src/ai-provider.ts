/**
 * packages/shared/src/ai-provider.ts
 *
 * THE portal-wide AI switch, and the one interface every AI call goes
 * through.
 *
 *   AI_PROVIDER=none     (the default — also any unset / unknown value)
 *                        No AI runs anywhere: /chat replies that AI is not
 *                        enabled, chat titles use the deterministic fallback,
 *                        builder MCP
 *                        agent tools report "not configured", and the
 *                        DevJock config-drift check and billing lookups stay
 *                        dormant.
 *   AI_PROVIDER=devjock  DevJock, with the portal's own DevJock credentials
 *                        (DEVJOCK_BEARER_TOKEN / DEVJOCK_REFRESH_TOKEN /
 *                        DEVJOCK_CLIENT_ID / DEVJOCK_PLATFORM_WORKSPACE_ID).
 *
 * The portal works fully without AI (workflows are programmatic, and builders
 * can do their AI work in Claude Desktop or Claude Code over the builder
 * MCP), so AI stays OFF until you choose to switch it on. The choke point is
 * isDevjockEnabled() in ./devjock, which requires AI_PROVIDER=devjock, so no
 * DevJock call can run with the switch off even if a caller forgets to ask.
 *
 * The model is bound on each agent in DevJock — the portal does not override
 * it per call.
 */

import {
  DEVJOCK_WORKSPACE_ID,
  devjockChat,
  devjockListAgents,
  devjockReadAgent,
  isDevjockEnabled,
} from './devjock';

export const AI_PROVIDERS = ['none', 'devjock'] as const;
export type AiProviderName = (typeof AI_PROVIDERS)[number];

/** Unset or unrecognised → 'none'. AI is opt-in. */
export function resolveAiProvider(
  env: Record<string, string | undefined> = process.env
): AiProviderName {
  return env.AI_PROVIDER?.trim().toLowerCase() === 'devjock' ? 'devjock' : 'none';
}

export interface AgentSummary {
  id: number;
  name: string;
  description: string | null;
  category: string | null;
  active: boolean;
}

export interface AgentChatRequest {
  agentId: number;
  message: string;
  /** Continue a conversation; null / absent starts a new one. */
  conversationId?: string | null;
  /** Name for a new conversation (ignored when continuing one). */
  title?: string;
  /** Provider-side task to link the conversation to. */
  taskId?: string;
  timeoutMs?: number | null;
}

export interface AgentChatResult {
  conversationId: string | null;
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  usageSource: 'char_based' | 'devjock_billing';
}

export interface AgentProvider {
  readonly name: AiProviderName;
  /** True only when this provider is selected AND fully configured. */
  isConfigured(): boolean;
  /** null = unavailable. */
  listAgents(): Promise<AgentSummary[] | null>;
  /** null = unavailable / unknown agent. */
  readAgent(agentId: number): Promise<unknown | null>;
  /** Throws AiDisabledError when AI is off; provider errors otherwise. */
  chat(req: AgentChatRequest): Promise<AgentChatResult>;
}

export class AiDisabledError extends Error {
  constructor() {
    super('AI is not enabled for this portal (AI_PROVIDER is not set to a configured provider).');
    this.name = 'AiDisabledError';
  }
}

const noAiProvider: AgentProvider = {
  name: 'none',
  isConfigured: () => false,
  listAgents: async () => null,
  readAgent: async () => null,
  chat: async () => {
    throw new AiDisabledError();
  },
};

export const devjockAgentProvider: AgentProvider = {
  name: 'devjock',
  isConfigured: () => isDevjockEnabled() && DEVJOCK_WORKSPACE_ID > 0,
  listAgents: () => devjockListAgents(DEVJOCK_WORKSPACE_ID),
  readAgent: (agentId) => devjockReadAgent(agentId),
  async chat(req) {
    if (!devjockAgentProvider.isConfigured()) throw new AiDisabledError();
    const response = await devjockChat({
      agent_id: req.agentId,
      workspace_id: DEVJOCK_WORKSPACE_ID,
      message: req.message,
      ...(req.conversationId
        ? { chat_id: req.conversationId }
        : { new_chat: true, ...(req.title ? { chat_session_name: req.title } : {}) }),
      ...(req.taskId ? { task_id: req.taskId } : {}),
      insert_user_context: false,
      ...(req.timeoutMs ? { timeout_ms: req.timeoutMs } : {}),
    });
    return {
      conversationId: response.chat_id || null,
      text: response.text,
      model: response.model || 'unknown',
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      costUsd: response.usage.cost_usd,
      usageSource: response.usage.estimation_method,
    };
  },
};

/** The provider the switch selects. */
export function getAgentProvider(
  env: Record<string, string | undefined> = process.env
): AgentProvider {
  return resolveAiProvider(env) === 'devjock' ? devjockAgentProvider : noAiProvider;
}

/** Is any AI available right now? (Selected AND configured.) */
export function isAiEnabled(): boolean {
  return getAgentProvider().isConfigured();
}
