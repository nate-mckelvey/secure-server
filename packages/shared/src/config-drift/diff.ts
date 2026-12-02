/**
 * packages/shared/src/config-drift/diff.ts
 *
 * Config-drift tripwire (R6) — the PURE deterministic config-drift differ.
 * Given one pinned agent EXPECTATION (from client.config.json
 * `devjock.expectedAgents`) and its LIVE config (projected from `read_agent_blueprint`
 * + `read_single_prompt`), it reports every way the live config has drifted
 * from what the operator pinned. Ported (trimmed) from the upstream project
 * packages/shared/src/grounding-drift/diff.ts.
 *
 * Pure — NO network, NO clock, NO server-only deps. The scheduled handler
 * does the I/O (fetching the live config) and feeds the results here.
 */

import type { ExpectedAgentConfig, LiveAgentConfig, LivePromptBody } from './expected-config';

export type DriftKind =
  | 'agent_unreadable'
  | 'model_mismatch'
  | 'tool_detached'
  | 'tool_added'
  | 'prompt_detached'
  | 'prompt_unreadable'
  | 'prompt_marker_missing';

export interface DriftFinding {
  agentId: number;
  slug: string;
  kind: DriftKind;
  /** Human-readable one-liner (safe to log + email; carries no secrets). */
  detail: string;
}

export interface AgentDriftResult {
  agentId: number;
  slug: string;
  findings: DriftFinding[];
  /** Convenience: findings.length === 0. */
  ok: boolean;
}

function sortedUnique<T>(xs: readonly T[]): T[] {
  return Array.from(new Set(xs)).sort();
}

/**
 * Diff one agent's live config against its expectation.
 *
 * @param expected   the pinned expectation.
 * @param live       the projected `read_agent_blueprint` result. `modelName: null` (or a
 *                   null read) is treated as `agent_unreadable`.
 * @param promptBodies the projected `read_single_prompt` results, one per
 *                   required-marker prompt id (missing/null body →
 *                   `prompt_unreadable`).
 */
export function diffAgentConfig(
  expected: ExpectedAgentConfig,
  live: LiveAgentConfig | null,
  promptBodies: readonly LivePromptBody[]
): AgentDriftResult {
  const findings: DriftFinding[] = [];
  const base = { agentId: expected.agentId, slug: expected.slug };

  // 1. Agent unreadable — fail closed, skip the rest (no live data to compare).
  if (!live || live.modelName === null) {
    findings.push({
      ...base,
      kind: 'agent_unreadable',
      detail: `read_agent_blueprint(${expected.agentId}) returned no usable config`,
    });
    return { ...base, findings, ok: false };
  }

  // 2. Model.
  if (live.modelName !== expected.expectedModelName) {
    findings.push({
      ...base,
      kind: 'model_mismatch',
      detail: `model expected '${expected.expectedModelName}', live '${live.modelName}'`,
    });
  }

  // 3. Tools — both directions (detached AND unexpected adds).
  const expectedTools = new Set(expected.expectedToolNames);
  const liveTools = new Set(live.toolNames);
  for (const t of sortedUnique(expected.expectedToolNames)) {
    if (!liveTools.has(t)) {
      findings.push({
        ...base,
        kind: 'tool_detached',
        detail: `expected tool '${t}' is not attached`,
      });
    }
  }
  for (const t of sortedUnique(live.toolNames)) {
    if (!expectedTools.has(t)) {
      findings.push({ ...base, kind: 'tool_added', detail: `unexpected tool '${t}' is attached` });
    }
  }

  // 4. Prompts — detachment of any expected prompt id.
  const livePromptIds = new Set(live.promptIds);
  for (const pid of expected.expectedPromptIds) {
    if (!livePromptIds.has(pid)) {
      findings.push({
        ...base,
        kind: 'prompt_detached',
        detail: `expected prompt ${pid} is not attached (live prompts: [${live.promptIds.join(', ')}])`,
      });
    }
  }

  // 5. Prompt markers — required section/contract substrings present.
  const bodyById = new Map(promptBodies.map((p) => [p.promptId, p.body]));
  for (const req of expected.requiredPromptMarkers) {
    const body = bodyById.get(req.promptId);
    if (body === undefined || body === null) {
      findings.push({
        ...base,
        kind: 'prompt_unreadable',
        detail: `read_single_prompt(${req.promptId}) returned no body`,
      });
      continue;
    }
    for (const marker of req.markers) {
      if (!body.includes(marker)) {
        findings.push({
          ...base,
          kind: 'prompt_marker_missing',
          detail: `prompt ${req.promptId} is missing required marker: "${marker}"`,
        });
      }
    }
  }

  return { ...base, findings, ok: findings.length === 0 };
}
