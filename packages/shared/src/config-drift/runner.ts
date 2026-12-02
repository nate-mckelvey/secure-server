/**
 * packages/shared/src/config-drift/runner.ts
 *
 * Config-drift tripwire (R6) — orchestrates the deterministic config-drift
 * check over the pinned expectations. Deps-injected (the live readers) so the
 * checker is unit-testable with no network; the defaults wrap the devjock
 * management-tool readers. Ported from the upstream project
 * packages/shared/src/grounding-drift/runner.ts.
 *
 * The runner does the (fail-safe) I/O and feeds the pure `diffAgentConfig`.
 * It NEVER throws — a reader that rejects is caught and surfaced as an
 * unreadable finding by the differ.
 */

import { devjockReadAgent, devjockReadPrompt } from '../devjock';
import type { ExpectedAgentConfig, LiveAgentConfig, LivePromptBody } from './expected-config';
import { diffAgentConfig, type AgentDriftResult, type DriftFinding } from './diff';

export interface ConfigDriftDeps {
  /** Read one agent's live config; null when unreadable. Must not throw. */
  readAgent: (agentId: number) => Promise<LiveAgentConfig | null>;
  /** Read one prompt body; `{ body: null }` when unreadable. Must not throw. */
  readPrompt: (promptId: number) => Promise<LivePromptBody>;
}

export interface ConfigDriftReport {
  /** Per-agent results, in pinned order. */
  results: AgentDriftResult[];
  /** All findings flattened across agents. */
  findings: DriftFinding[];
  /** No findings across any agent. */
  ok: boolean;
}

/**
 * Consecutive read_agent_blueprint-null agents that stop the sweep. During a full
 * DevJock outage every read fails fast, but N pinned agents × (agent +
 * prompt) reads is still pointless round-trips per sweep; after this many
 * consecutive unreadable agents the remainder is marked unreadable WITHOUT
 * reading (same non-drift `agent_unreadable` classification the differ gives
 * a null read).
 */
export const CONSECUTIVE_UNREADABLE_BREAKER = 3;

/** Default deps — the real devjock management-tool readers (fail-safe). */
export const defaultConfigDriftDeps: ConfigDriftDeps = {
  readAgent: devjockReadAgent,
  readPrompt: devjockReadPrompt,
};

/**
 * Compare every pinned agent's LIVE config against its expectation.
 * @param registry the pinned expectations (from `loadExpectedAgentConfigs`).
 * @param deps     the live readers (defaults to the devjock management readers).
 */
export async function checkAgentConfigDrift(
  registry: readonly ExpectedAgentConfig[],
  deps: ConfigDriftDeps = defaultConfigDriftDeps
): Promise<ConfigDriftReport> {
  const results: AgentDriftResult[] = [];

  let consecutiveUnreadable = 0;
  for (const expected of registry) {
    // Breaker tripped — DevJock looks down; classify the rest of the pinned
    // set unreadable without issuing further reads.
    if (consecutiveUnreadable >= CONSECUTIVE_UNREADABLE_BREAKER) {
      results.push(diffAgentConfig(expected, null, nullPromptBodies(expected)));
      continue;
    }

    let live: LiveAgentConfig | null = null;
    try {
      live = await deps.readAgent(expected.agentId);
    } catch {
      live = null;
    }

    if (live === null) {
      consecutiveUnreadable += 1;
      // The differ short-circuits to `agent_unreadable` on a null read and
      // never consults the prompt bodies — skip those reads too (don't grind
      // a down DevJock with reads whose results are unused).
      results.push(diffAgentConfig(expected, null, nullPromptBodies(expected)));
      continue;
    }
    consecutiveUnreadable = 0;

    const promptBodies: LivePromptBody[] = [];
    for (const req of expected.requiredPromptMarkers) {
      try {
        promptBodies.push(await deps.readPrompt(req.promptId));
      } catch {
        promptBodies.push({ promptId: req.promptId, body: null });
      }
    }

    results.push(diffAgentConfig(expected, live, promptBodies));
  }

  const findings = results.flatMap((r) => r.findings);
  return { results, findings, ok: findings.length === 0 };
}

/** Placeholder null bodies for an agent classified without prompt reads. */
function nullPromptBodies(expected: ExpectedAgentConfig): LivePromptBody[] {
  return expected.requiredPromptMarkers.map((req) => ({ promptId: req.promptId, body: null }));
}
