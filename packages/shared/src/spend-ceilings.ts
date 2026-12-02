/**
 * packages/shared/src/spend-ceilings.ts
 *
 * R2 (promise-audit Wave 2) — per-agent spend ceilings, "in code". Ports the
 * upstream doctrine (packages/shared/src/agent-cap-registry.ts + the 13
 * run-*.ts enforcement sites) into the chassis:
 *
 *   - DOLLAR FIGURES ARE STRINGS in config (exact decimal form) — JS floats
 *     invite representation artifacts on figures whose whole value is being
 *     checkable. They are parsed to numbers only at the comparison site.
 *   - ENFORCEMENT IS STRICTLY GREATER-THAN: a run costing EXACTLY the cap
 *     passes; enforcement stops runs ABOVE the cap, not AT it. Copy must say
 *     "never spends more than", not "stopped at the ceiling".
 *   - Soft threshold: crossing it (strictly above) logs/audits a warning;
 *     the run proceeds.
 *
 * WHERE CONFIG LIVES: `client.config.json` → `spendCeilings` block (sibling
 * of `devjock`, which R6's expectedAgents already made the per-client
 * versioned-config home):
 *
 *   "spendCeilings": {
 *     "defaultPerInvocationUsd": null,   // string | null; null → env/builtin
 *     "monthlyBudgetUsd": null,          // string | null; display+digest only
 *     "agents": [
 *       { "slug": "client-orchestrator", "hardCapUsd": "0.25",
 *         "softWarnUsd": "0.10", "timeoutMs": 120000 }
 *     ]
 *   }
 *
 * Unlisted agents get the default hard ceiling: config
 * `defaultPerInvocationUsd` → env `DEVJOCK_DEFAULT_INVOCATION_CEILING_USD` →
 * the built-in `DEFAULT_INVOCATION_CEILING_USD` ($1.00). There is always a
 * ceiling — an unconfigured agent is bounded, not unbounded.
 *
 * ENFORCEMENT POINT: the chassis learns an invocation's REAL cost only
 * AFTER the call returns (DevJock billing-ledger lookup — see devjock.ts).
 * So enforcement is post-call: the spend has physically happened, but a
 * hard-exceeded response is NOT shown/acted on, downstream work halts, an
 * error ledger row + audit row are written, and the user is told the run
 * was stopped by a spend ceiling. That is honest containment, not
 * prevention — the timeout + per-message granularity bound the blast
 * radius. (the upstream project's workers have the same post-hoc shape.)
 *
 * `monthlyBudgetUsd` is DISPLAY + DIGEST ONLY today ("$X of $Y this month"
 * on /usage). A hard monthly cutoff is future work — it needs a spend
 * aggregate at call time and a designed lockout UX, not a silent mid-month
 * failure mode.
 *
 * Loader discipline: lazy, fail-safe (NEVER throws), process-cached (the
 * file ships with the deploy; a config change is a deploy). Pure helpers
 * exported for direct unit testing.
 */

import { readClientConfigSection } from './client-config';

/** Built-in last-resort per-invocation hard ceiling (USD, exact string). */
export const DEFAULT_INVOCATION_CEILING_USD = '1.00';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One agent's configured ceilings (config entry, validated). */
export interface AgentSpendCeilingEntry {
  /** agent_invocations.agent_id slug this entry applies to. */
  slug: string;
  /** Hard per-invocation ceiling, USD (exact decimal string). */
  hardCapUsd: string;
  /** Soft warning threshold, USD (exact decimal string), or null (no soft warn). */
  softWarnUsd: string | null;
  /** Per-call timeout override, milliseconds, or null (transport default). */
  timeoutMs: number | null;
}

/** The parsed spendCeilings block. */
export interface SpendCeilingsConfig {
  /** Per-agent entries keyed by slug. */
  agents: ReadonlyMap<string, AgentSpendCeilingEntry>;
  /** Config-level default hard ceiling (string) or null. */
  defaultPerInvocationUsd: string | null;
  /** Per-tenant monthly budget (display + digest only) or null. */
  monthlyBudgetUsd: string | null;
  /** Human-readable problems; malformed entries are skipped, never fatal. */
  errors: string[];
}

/** A resolved, always-present ceiling for one agent invocation. */
export interface ResolvedSpendCeiling {
  hardCapUsd: string;
  softWarnUsd: string | null;
  timeoutMs: number | null;
  /** Where the hard cap came from. */
  source: 'agent_config' | 'code_default' | 'client_default' | 'env_default' | 'builtin_default';
}

/** An agent's own ceiling declared in code (e.g. a worker agent's agent-config.ts). */
export interface CodeDefaultCeiling {
  hardCapUsd: string;
  softWarnUsd: string | null;
  timeoutMs: number | null;
}

export type SpendCeilingVerdict = 'ok' | 'soft_warn' | 'hard_exceeded';

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Positive-decimal-string check ("0.25", "1", "12.5000"). */
export function isUsdString(v: unknown): v is string {
  return typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) && Number(v) > 0;
}

/**
 * Verdict for one invocation cost against a resolved ceiling. STRICTLY
 * GREATER-THAN on both thresholds (upstream enforcement doctrine). Never
 * throws; a non-finite/negative cost is 'ok' (nothing real to stop — the
 * ledger row still records whatever happened).
 */
export function evaluateSpendCeiling(
  costUsd: number,
  ceiling: Pick<ResolvedSpendCeiling, 'hardCapUsd' | 'softWarnUsd'>
): SpendCeilingVerdict {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return 'ok';
  const hard = Number(ceiling.hardCapUsd);
  if (Number.isFinite(hard) && costUsd > hard) return 'hard_exceeded';
  if (ceiling.softWarnUsd !== null) {
    const soft = Number(ceiling.softWarnUsd);
    if (Number.isFinite(soft) && costUsd > soft) return 'soft_warn';
  }
  return 'ok';
}

/** Validate one raw spendCeilings.agents entry. */
export function parseAgentCeilingEntry(
  raw: unknown,
  index: number
): { entry: AgentSpendCeilingEntry } | { error: string } {
  const at = `spendCeilings.agents[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: `${at}: not an object` };
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.slug !== 'string' || o.slug.trim().length === 0) {
    return { error: `${at}: slug must be a non-empty string` };
  }
  if (!isUsdString(o.hardCapUsd)) {
    return { error: `${at}: hardCapUsd must be a positive decimal string (e.g. "0.25")` };
  }
  let softWarnUsd: string | null = null;
  if (o.softWarnUsd !== undefined && o.softWarnUsd !== null) {
    if (!isUsdString(o.softWarnUsd)) {
      return { error: `${at}: softWarnUsd must be a positive decimal string or null` };
    }
    softWarnUsd = (o.softWarnUsd as string).trim();
    if (Number(softWarnUsd) > Number(o.hardCapUsd)) {
      return { error: `${at}: softWarnUsd must not exceed hardCapUsd` };
    }
  }
  let timeoutMs: number | null = null;
  if (o.timeoutMs !== undefined && o.timeoutMs !== null) {
    if (typeof o.timeoutMs !== 'number' || !Number.isInteger(o.timeoutMs) || o.timeoutMs <= 0) {
      return { error: `${at}: timeoutMs must be a positive integer or null` };
    }
    timeoutMs = o.timeoutMs;
  }
  return {
    entry: {
      slug: (o.slug as string).trim(),
      hardCapUsd: (o.hardCapUsd as string).trim(),
      softWarnUsd,
      timeoutMs,
    },
  };
}

/** Parse a raw client.config.json object's spendCeilings block. Never throws. */
export function parseSpendCeilingsConfig(parsed: unknown): SpendCeilingsConfig {
  return parseSpendCeilingsSection(
    parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>).spendCeilings
      : undefined
  );
}

function emptySpendCeilings(errors: string[]): SpendCeilingsConfig {
  return { agents: new Map(), defaultPerInvocationUsd: null, monthlyBudgetUsd: null, errors };
}

/** Parse the spendCeilings section's value. Never throws. */
function parseSpendCeilingsSection(block: unknown): SpendCeilingsConfig {
  const errors: string[] = [];
  const empty = emptySpendCeilings(errors);
  if (block === undefined || block === null) {
    // Not configured — a valid dormant state (fresh fork); defaults apply.
    return empty;
  }
  if (typeof block !== 'object' || Array.isArray(block)) {
    errors.push('spendCeilings must be an object');
    return empty;
  }
  const o = block as Record<string, unknown>;

  let defaultPerInvocationUsd: string | null = null;
  if (o.defaultPerInvocationUsd !== undefined && o.defaultPerInvocationUsd !== null) {
    if (isUsdString(o.defaultPerInvocationUsd)) {
      defaultPerInvocationUsd = (o.defaultPerInvocationUsd as string).trim();
    } else {
      errors.push('spendCeilings.defaultPerInvocationUsd must be a positive decimal string');
    }
  }

  let monthlyBudgetUsd: string | null = null;
  if (o.monthlyBudgetUsd !== undefined && o.monthlyBudgetUsd !== null) {
    if (isUsdString(o.monthlyBudgetUsd)) {
      monthlyBudgetUsd = (o.monthlyBudgetUsd as string).trim();
    } else {
      errors.push('spendCeilings.monthlyBudgetUsd must be a positive decimal string');
    }
  }

  const agents = new Map<string, AgentSpendCeilingEntry>();
  const rawAgents = o.agents ?? [];
  if (!Array.isArray(rawAgents)) {
    errors.push('spendCeilings.agents must be an array');
  } else {
    for (let i = 0; i < rawAgents.length; i++) {
      const result = parseAgentCeilingEntry(rawAgents[i], i);
      if ('error' in result) {
        errors.push(result.error);
        continue;
      }
      if (agents.has(result.entry.slug)) {
        errors.push(`spendCeilings.agents[${i}]: duplicate slug "${result.entry.slug}"`);
        continue;
      }
      agents.set(result.entry.slug, result.entry);
    }
  }

  return { agents, defaultPerInvocationUsd, monthlyBudgetUsd, errors };
}

/**
 * Resolve the ceiling for one agent slug. ALWAYS returns a hard cap:
 *   agent entry → the agent's own code default (when the caller passes one)
 *   → config default → env DEVJOCK_DEFAULT_INVOCATION_CEILING_USD
 *   → built-in $1.00.
 * (env value must be a positive decimal string; anything else is ignored.)
 */
export function resolveAgentCeiling(
  slug: string,
  config: SpendCeilingsConfig,
  env: Record<string, string | undefined> = process.env,
  codeDefault?: CodeDefaultCeiling
): ResolvedSpendCeiling {
  const entry = config.agents.get(slug);
  if (entry) {
    return {
      hardCapUsd: entry.hardCapUsd,
      softWarnUsd: entry.softWarnUsd,
      timeoutMs: entry.timeoutMs,
      source: 'agent_config',
    };
  }
  if (codeDefault) return { ...codeDefault, source: 'code_default' };
  if (config.defaultPerInvocationUsd !== null) {
    return {
      hardCapUsd: config.defaultPerInvocationUsd,
      softWarnUsd: null,
      timeoutMs: null,
      source: 'client_default',
    };
  }
  const envDefault = env.DEVJOCK_DEFAULT_INVOCATION_CEILING_USD;
  if (isUsdString(envDefault)) {
    return {
      hardCapUsd: envDefault.trim(),
      softWarnUsd: null,
      timeoutMs: null,
      source: 'env_default',
    };
  }
  return {
    hardCapUsd: DEFAULT_INVOCATION_CEILING_USD,
    softWarnUsd: null,
    timeoutMs: null,
    source: 'builtin_default',
  };
}

/**
 * The user-facing reply when a hard ceiling stops a run. Constant so the
 * chat surface, tests, and docs quote one string.
 */
export const CEILING_STOP_USER_MESSAGE =
  'This response was stopped by a spend ceiling: the AI run cost more than the ' +
  'per-run limit configured for this portal, so its output was withheld and no ' +
  'follow-up actions ran. The run and its cost are recorded on your Usage page. ' +
  'Please try a smaller request, or contact your administrator about the limit.';

/** Ledger error string for a hard-exceeded row (goes in errorMessage). */
export function buildCeilingExceededError(opts: {
  agentSlug: string;
  costUsd: number;
  hardCapUsd: string;
  source: ResolvedSpendCeiling['source'];
}): string {
  return (
    `[CEILING_EXCEEDED] agent "${opts.agentSlug}" run cost ` +
    `$${opts.costUsd.toFixed(8)} > hard ceiling $${opts.hardCapUsd} ` +
    `(${opts.source}). Output withheld; downstream halted.`
  );
}

// ---------------------------------------------------------------------------
// Loader (fail-safe, process-cached by readClientConfigSection)
// ---------------------------------------------------------------------------

/**
 * Load the spendCeilings block from client.config.json. NEVER throws; a
 * missing/unreadable file yields the empty config (defaults still bound
 * every agent).
 */
export function loadSpendCeilingsConfig(opts?: { configPath?: string }): SpendCeilingsConfig {
  return readClientConfigSection('spendCeilings', {
    parse: parseSpendCeilingsSection,
    unavailable: (error) => emptySpendCeilings([error]),
    configPath: opts?.configPath,
  });
}
