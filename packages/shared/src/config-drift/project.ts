/**
 * packages/shared/src/config-drift/project.ts
 *
 * Config-drift tripwire (R6) — PURE projections from raw DevJock
 * management-tool results (`read_agent_blueprint` / `read_single_prompt`) into the
 * normalized `LiveAgentConfig` / `LivePromptBody` shapes the differ compares
 * against. Ported from the upstream project.
 *
 * Kept separate from devjock.ts so the transport layer can import these
 * without an import cycle (devjock → project → expected-config; project never
 * imports devjock). Pure — NO network, NO clock, NO fs.
 */

import type { LiveAgentConfig, LivePromptBody } from './expected-config';

function asRecord(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
}

/**
 * Project a raw `read_agent_blueprint` payload into a `LiveAgentConfig`. Returns null
 * when the payload is unusable (not an object, or no numeric `id`) — the
 * differ maps that to an `agent_unreadable` finding (fail closed).
 */
export function projectLiveAgentConfig(raw: unknown): LiveAgentConfig | null {
  const o = asRecord(raw);
  if (!o || typeof o.id !== 'number') return null;

  const model = asRecord(o.ai_model);
  const modelName = model && typeof model.name === 'string' ? model.name : null;

  const promptIds = Array.isArray(o.prompt_ids)
    ? o.prompt_ids.filter((x): x is number => typeof x === 'number')
    : [];

  const toolNames = Array.isArray(o.tools)
    ? o.tools
        .map((t) => {
          const tr = asRecord(t);
          return tr && typeof tr.name === 'string' ? tr.name : null;
        })
        .filter((x): x is string => x !== null)
    : [];

  return { agentId: o.id, modelName, promptIds, toolNames };
}

/**
 * Project a raw `read_single_prompt` payload into a `LivePromptBody`. A
 * missing / non-string `prompt` field yields `body: null` — the differ maps
 * that to a `prompt_unreadable` finding (fail closed).
 */
export function projectLivePromptBody(promptId: number, raw: unknown): LivePromptBody {
  const o = asRecord(raw);
  const body = o && typeof o.prompt === 'string' ? o.prompt : null;
  return { promptId, body };
}
