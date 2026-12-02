/**
 * packages/shared/src/config-drift/expected-config.ts
 *
 * Config-drift tripwire (R6) — the EXPECTED-CONFIG shapes + the loader that
 * reads the pinned expectations from `client.config.json`
 * (`devjock.expectedAgents`).
 *
 * WHY A JSON FILE, NOT AN IN-REPO TS REGISTRY: the upstream original pins a
 * static registry because its agent ids are stable, long-lived prod ids. The
 * chassis can't hardcode ids — every client fork provisions its OWN
 * orchestrator (env-resolved via DEVJOCK_ORCHESTRATOR_AGENT_ID) plus optional
 * per-user-type agents (`user_types.devjock_agent_id`), and the portal's
 * DevJock identity already lives in `client.config.json` (devjock.*). The
 * expected config therefore lives NEXT TO those ids:
 * `devjock.expectedAgents[]`, pinned per client by
 * scripts/devjock/pin-expected-config.mjs after provisioning (see
 * docs/runbooks/config-drift-check.md).
 *
 * HOW TO UPDATE WHEN AN AGENT LEGITIMATELY CHANGES: a sanctioned model/tool/
 * prompt change is a re-pin (`node scripts/devjock/pin-expected-config.mjs`)
 * committed in the SAME PR / same working session as the DevJock change — so
 * a deliberate change is a deliberate edit, and a mystery alarm means an
 * unsanctioned drift.
 *
 * The TYPES here are pure. The LOADER does lazy, fail-safe filesystem reads
 * (never throws; returns errors as strings) — it is only invoked by the
 * scheduler handler + tests, never at module load.
 */

import { readClientConfigSection } from '../client-config';

/** A required prompt section, expressed as substrings that MUST appear verbatim. */
export interface ExpectedPromptMarkers {
  /** DevJock prompt id (matched against the agent's attached prompt_ids). */
  promptId: number;
  /**
   * Load-bearing substrings the prompt body MUST contain (stable section
   * headers or contract phrases). Missing any one = a `prompt_marker_missing`
   * drift finding.
   */
  markers: readonly string[];
}

/** One pinned agent's expected configuration. */
export interface ExpectedAgentConfig {
  /** DevJock agent id (this client's workspace). */
  agentId: number;
  /** Human-readable name for findings (usually the DevJock agent name). */
  slug: string;
  /** Expected `ai_model.name` exactly as `read_agent_blueprint` returns it. */
  expectedModelName: string;
  /** Expected attached `prompt_ids` (order-insensitive). */
  expectedPromptIds: readonly number[];
  /** Expected attached tool `name`s exactly as `read_agent_blueprint` returns them. */
  expectedToolNames: readonly string[];
  /** Optional required prompt sections, per attached prompt. */
  requiredPromptMarkers: readonly ExpectedPromptMarkers[];
}

// ── Live-config shapes (what the drift checker compares the expectation to) ───

/** Normalized live agent config, projected from a `read_agent_blueprint` result. */
export interface LiveAgentConfig {
  agentId: number;
  /** `ai_model.name`, or null when unreadable. */
  modelName: string | null;
  promptIds: number[];
  /** Attached tool `name`s exactly as returned. */
  toolNames: string[];
}

/** Normalized live prompt body, projected from a `read_single_prompt` result. */
export interface LivePromptBody {
  promptId: number;
  /** The prompt text, or null when unreadable. */
  body: string | null;
}

// ── client.config.json loader (lazy, fail-safe) ──────────────────────────────

export interface LoadExpectedAgentConfigsResult {
  /** Every well-formed pinned expectation, in file order. */
  configs: ExpectedAgentConfig[];
  /**
   * Human-readable problems (missing file, bad JSON, malformed entries).
   * A malformed entry is SKIPPED and reported here — the checker still runs
   * over the well-formed remainder.
   */
  errors: string[];
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** Validate one raw expectedAgents entry. Returns the config or an error string. */
export function parseExpectedAgentEntry(
  raw: unknown,
  index: number
): { config: ExpectedAgentConfig } | { error: string } {
  const at = `expectedAgents[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: `${at}: not an object` };
  }
  const o = raw as Record<string, unknown>;
  if (!isPositiveInt(o.agentId)) return { error: `${at}: agentId must be a positive integer` };
  if (!isNonEmptyString(o.slug)) return { error: `${at}: slug must be a non-empty string` };
  if (!isNonEmptyString(o.expectedModelName)) {
    return { error: `${at}: expectedModelName must be a non-empty string` };
  }

  const promptIds = o.expectedPromptIds ?? [];
  if (!Array.isArray(promptIds) || !promptIds.every(isPositiveInt)) {
    return { error: `${at}: expectedPromptIds must be an array of positive integers` };
  }
  const toolNames = o.expectedToolNames ?? [];
  if (!Array.isArray(toolNames) || !toolNames.every(isNonEmptyString)) {
    return { error: `${at}: expectedToolNames must be an array of non-empty strings` };
  }

  const rawMarkers = o.requiredPromptMarkers ?? [];
  if (!Array.isArray(rawMarkers)) {
    return { error: `${at}: requiredPromptMarkers must be an array` };
  }
  const requiredPromptMarkers: ExpectedPromptMarkers[] = [];
  for (let m = 0; m < rawMarkers.length; m++) {
    const entry = rawMarkers[m] as Record<string, unknown> | null;
    if (
      !entry ||
      typeof entry !== 'object' ||
      !isPositiveInt(entry.promptId) ||
      !Array.isArray(entry.markers) ||
      !entry.markers.every(isNonEmptyString)
    ) {
      return {
        error: `${at}.requiredPromptMarkers[${m}]: needs {promptId: positive int, markers: string[]}`,
      };
    }
    requiredPromptMarkers.push({
      promptId: entry.promptId,
      markers: entry.markers as string[],
    });
  }

  return {
    config: {
      agentId: o.agentId,
      slug: o.slug.trim(),
      expectedModelName: o.expectedModelName.trim(),
      expectedPromptIds: promptIds as number[],
      expectedToolNames: (toolNames as string[]).map((t) => t.trim()),
      requiredPromptMarkers,
    },
  };
}

/**
 * Load + validate the pinned expectations from `client.config.json`
 * (`devjock.expectedAgents`). NEVER throws — every failure mode (file
 * missing, unparseable JSON, malformed entries, duplicate agent ids) lands
 * in `errors` and the well-formed remainder is returned.
 */
export function loadExpectedAgentConfigs(opts?: {
  configPath?: string;
}): LoadExpectedAgentConfigsResult {
  return readClientConfigSection('devjock', {
    parse: parseExpectedAgentsSection,
    unavailable: (error) => ({ configs: [], errors: [error] }),
    configPath: opts?.configPath,
  });
}

/** Parse the devjock section's `expectedAgents`. Never throws. */
function parseExpectedAgentsSection(devjock: unknown): LoadExpectedAgentConfigsResult {
  const errors: string[] = [];
  const rawList =
    devjock && typeof devjock === 'object'
      ? (devjock as Record<string, unknown>).expectedAgents
      : undefined;
  if (rawList === undefined || rawList === null) {
    // Not pinned yet — a valid dormant state (fresh fork), not an error.
    return { configs: [], errors: [] };
  }
  if (!Array.isArray(rawList)) {
    return { configs: [], errors: ['devjock.expectedAgents must be an array'] };
  }

  const configs: ExpectedAgentConfig[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < rawList.length; i++) {
    const result = parseExpectedAgentEntry(rawList[i], i);
    if ('error' in result) {
      errors.push(result.error);
      continue;
    }
    if (seen.has(result.config.agentId)) {
      errors.push(`expectedAgents[${i}]: duplicate agentId ${result.config.agentId}`);
      continue;
    }
    seen.add(result.config.agentId);
    configs.push(result.config);
  }

  return { configs, errors };
}
