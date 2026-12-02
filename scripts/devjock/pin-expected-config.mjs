/**
 * scripts/devjock/pin-expected-config.mjs
 *
 * Config-drift tripwire (R6) — PIN the live DevJock agent config into
 * `client.config.json` (`devjock.expectedAgents`) so the weekly
 * `config-drift-check` cron can diff the live config against it.
 *
 * For each agent id it reads the LIVE config via `read_agent_blueprint` (same MCP
 * endpoint + bearer the portal chat uses) and records:
 *   { agentId, slug (agent name), expectedModelName (ai_model.name),
 *     expectedPromptIds (prompt_ids), expectedToolNames (tools[].name) }
 *
 * Existing pins for the same agentId are REPLACED (re-pin after a sanctioned
 * change); pins for other agents are kept. `requiredPromptMarkers` on a kept
 * OR re-pinned entry are preserved — markers are hand-curated (load-bearing
 * prompt substrings), never auto-derived.
 *
 * Which agents: every id passed via --agent (repeatable), plus — unless
 * --no-defaults — the provisioned orchestrator (client.config.json
 * devjock.orchestratorAgentId). Per-user-type agent ids live in the portal DB
 * (user_types.devjock_agent_id): pass them explicitly with --agent.
 *
 * Usage:
 *   DEVJOCK_BEARER_TOKEN=… node scripts/devjock/pin-expected-config.mjs \
 *     [--agent <id>]... [--no-defaults] [--dry]
 *
 * See docs/runbooks/config-drift-check.md for the full operating doctrine.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cfgPath = resolve(repoRoot, 'client.config.json');
const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));

const API_URL = process.env.DEVJOCK_API_URL ?? 'https://tasks-mcp.devjock.com/mcp/';
const TOKEN = process.env.DEVJOCK_BEARER_TOKEN;
if (!TOKEN) {
  console.error('pin-expected-config: DEVJOCK_BEARER_TOKEN is not set in the environment.');
  process.exit(2);
}

const args = process.argv.slice(2);
const DRY = args.includes('--dry');
const NO_DEFAULTS = args.includes('--no-defaults');

const agentIds = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--agent') {
    const id = Number(args[i + 1]);
    if (!Number.isInteger(id) || id <= 0) {
      console.error(`pin-expected-config: --agent needs a positive integer, got "${args[i + 1]}"`);
      process.exit(2);
    }
    agentIds.push(id);
  }
}
if (!NO_DEFAULTS && Number.isInteger(cfg.devjock?.orchestratorAgentId)) {
  agentIds.push(cfg.devjock.orchestratorAgentId);
}
const uniqueIds = [...new Set(agentIds)];
if (uniqueIds.length === 0) {
  console.error(
    'pin-expected-config: no agents to pin. Pass --agent <id> (repeatable) or set devjock.orchestratorAgentId in client.config.json (see docs/devjock-orchestrator.md).'
  );
  process.exit(2);
}

// ---- transport (same shape as sync-mcp-tools.mjs) ---------------------------

let rid = 1;
async function call(name, callArgs) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rid++,
      method: 'tools/call',
      params: { name, arguments: callArgs },
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${name}: HTTP_${res.status}: ${text.slice(0, 300)}`);
  const dl = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('data: '));
  const raw = dl.length ? dl[dl.length - 1].slice(6) : text;
  const env = JSON.parse(raw);
  if (env.error) throw new Error(`${name}: JSONRPC ${env.error.code}: ${env.error.message}`);
  const r = env.result;
  if (r.isError) {
    const errText = (r.content ?? [])
      .map((c) => c.text)
      .filter(Boolean)
      .join('\n');
    throw new Error(`${name}: tool error: ${errText.slice(0, 400)}`);
  }
  if (r.structuredContent) return r.structuredContent;
  const t = (r.content ?? [])
    .map((c) => c.text)
    .filter(Boolean)
    .join('\n');
  try {
    return JSON.parse(t);
  } catch {
    return { _text: t };
  }
}

// ---- pin --------------------------------------------------------------------

console.log(
  `pin-expected-config: pinning ${uniqueIds.length} agent(s) [${uniqueIds.join(', ')}]${DRY ? ' (DRY RUN)' : ''}`
);

const existing = Array.isArray(cfg.devjock?.expectedAgents) ? cfg.devjock.expectedAgents : [];
const byId = new Map(existing.map((e) => [e.agentId, e]));

for (const agentId of uniqueIds) {
  const raw = await call('read_agent_blueprint', { agent_id: agentId });
  if (typeof raw?.id !== 'number') {
    console.error(
      `pin-expected-config: read_agent_blueprint(${agentId}) returned no usable config — aborting (nothing written).`
    );
    process.exit(1);
  }
  const modelName = typeof raw.ai_model?.name === 'string' ? raw.ai_model.name : null;
  if (!modelName) {
    console.error(
      `pin-expected-config: agent ${agentId} has no ai_model.name — aborting (nothing written).`
    );
    process.exit(1);
  }
  const promptIds = Array.isArray(raw.prompt_ids)
    ? raw.prompt_ids.filter((x) => typeof x === 'number')
    : [];
  const toolNames = Array.isArray(raw.tools)
    ? raw.tools.map((t) => t?.name).filter((n) => typeof n === 'string')
    : [];
  const prior = byId.get(agentId);
  const entry = {
    agentId,
    slug: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : `agent-${agentId}`,
    expectedModelName: modelName,
    expectedPromptIds: promptIds,
    expectedToolNames: toolNames,
    // Hand-curated markers survive a re-pin.
    ...(prior?.requiredPromptMarkers?.length
      ? { requiredPromptMarkers: prior.requiredPromptMarkers }
      : {}),
  };
  byId.set(agentId, entry);
  console.log(
    `  [pin] ${agentId} ${entry.slug}: model=${modelName}, prompts=[${promptIds.join(', ')}], tools=${toolNames.length}${prior ? ' (re-pinned)' : ''}`
  );
}

const next = [...byId.values()].sort((a, b) => a.agentId - b.agentId);

if (DRY) {
  console.log('\n[dry] would write devjock.expectedAgents =');
  console.log(JSON.stringify(next, null, 2));
  process.exit(0);
}

cfg.devjock = { ...(cfg.devjock ?? {}), expectedAgents: next };
writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
console.log(`
================ pin-expected-config: DONE ================
  ${next.length} expectation(s) pinned in client.config.json (devjock.expectedAgents).

Next steps:
  1. Commit the client.config.json change (a pin is a code-reviewed artifact).
  2. Arm the weekly check when ready: ENABLE_CONFIG_DRIFT_CHECK=1 in the prod
     env + pm2 reload (see docs/runbooks/config-drift-check.md).
  3. After any SANCTIONED agent change, re-run this script in the same
     working session so the alarm only ever means unsanctioned drift.
`);
