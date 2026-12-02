/**
 * scripts/devjock/provision-orchestrator.mjs
 *
 * Provision the client's DevJock ops-orchestrator agent to full DJAF canon —
 * the automation of NEW-CLIENT-PORTAL-SOP.md §20 (worked example:
 * docs/devjock-orchestrator.md).
 *
 * GROUNDING DOCTRINE: no id is ever hardcoded or trusted from a doc or an
 * agent's quote. Every id is resolved live per run:
 *   - prompt category/type ids: parsed from the live create_prompt tool
 *     schema's own enumerated descriptions,
 *   - model / lifecycle / status / label ids: matched by NAME from live
 *     ensure_context catalogs,
 *   - workspace: verified to exist via list_workspaces.
 * Ambiguity or a missing name = hard fail with candidates printed, never a
 * silent guess. (Agents have mis-quoted ids before — hence this doctrine.)
 *
 * What it creates (in order):
 *   1. purpose + workflow prompts from scripts/devjock/prompts/*.md templates
 *      (category purpose/workflow, type single_agent, sort 100/200)
 *   2. the agent `<slug>-ops-orchestrator` (category agent, scope workspace,
 *      model resolved by name; prompts attached at create)
 *   3. an `ai: Agentic Infrastructure` group (reused if it already exists)
 *   4. the maintainer-of-record task `agent-<name>-<id> — maintainer`
 *      (lifecycle Code, status Ongoing, label maintainer) in that group
 *   5. content_owner_task + maintained_by_task set on the agent AND both
 *      prompts; prompts renamed to canonical agent-{name}-{id}-{category}
 *      with YAML frontmatter linking the maintainer task
 *   6. optional smoke test (chat_with_ai) with --smoke
 *   7. writes the resulting ids back into client.config.json (devjock.*)
 *
 * NOT automated (by design): workspace creation (a DevJock-admin decision;
 * pass an EXISTING workspace id) and the workspace-scoped MCP bearer
 * credential (admin-UI only — printed as a manual step; see
 * docs/devjock-orchestrator.md).
 *
 * Usage:
 *   DEVJOCK_BEARER_TOKEN=… node scripts/devjock/provision-orchestrator.mjs \
 *     --workspace 57 [--type accounting] [--model claude-sonnet-latest] [--dry] [--smoke]
 *
 * Flags:
 *   --workspace <id>  REQUIRED unless client.config.json devjock.workspaceId
 *                     is set. Must already exist.
 *   --type <key>      Provision a PER-USER-TYPE orchestrator
 *                     (`<slug>-<key>-orchestrator`) instead of the portal
 *                     default. The key must match the type's key in
 *                     /admin/user-types; afterwards paste the printed agent
 *                     id into that type's form — members of the type then
 *                     chat with THIS agent (its prompt stack + tool set are
 *                     the type's access boundary). Does NOT touch
 *                     client.config.json.
 *   --model <query>   Substring match against the live model catalog
 *                     (default: claude-sonnet-latest). --model-id <id> to
 *                     pin explicitly (still verified against the catalog).
 *   --blurb <text>    One-paragraph "what the client is" for the purpose
 *                     prompt (default: a generic placeholder; refine the
 *                     prompt stack later with /agentic-engineer).
 *   --dry             Print every planned call; write nothing.
 *   --smoke           After provisioning, send a chat_with_ai turn and print
 *                     the reply.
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
  console.error('provision-orchestrator: DEVJOCK_BEARER_TOKEN is not set in the environment.');
  process.exit(2);
}

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const DRY = args.includes('--dry');
const SMOKE = args.includes('--smoke');
const TYPE_KEY = flag('--type') ?? null;
if (TYPE_KEY !== null && !/^[a-z][a-z0-9_-]{1,63}$/.test(TYPE_KEY)) {
  console.error(
    `provision-orchestrator: --type must be a lowercase slug (a-z, 0-9, _ or -), got "${TYPE_KEY}"`
  );
  process.exit(2);
}
const WORKSPACE_ID = Number(flag('--workspace') ?? cfg.devjock?.workspaceId);
const MODEL_QUERY = flag('--model') ?? 'claude-sonnet-latest';
const MODEL_ID_OVERRIDE = flag('--model-id') ? Number(flag('--model-id')) : null;
const BLURB =
  flag('--blurb') ??
  `${cfg.client.name} uses this portal. Refine this section with the /agentic-engineer skill once the client's business model is documented.`;

if (!Number.isInteger(WORKSPACE_ID) || WORKSPACE_ID <= 0) {
  console.error(
    'provision-orchestrator: pass --workspace <id> (or set devjock.workspaceId in client.config.json). Workspace creation is a DevJock-admin step — this script never creates one.'
  );
  process.exit(2);
}

const slug = cfg.client.slug;
const AGENT_NAME = TYPE_KEY ? `${slug}-${TYPE_KEY}-orchestrator` : `${slug}-ops-orchestrator`;
const GROUP_NAME = 'ai: Agentic Infrastructure';
const TYPE_LABEL = TYPE_KEY
  ? TYPE_KEY.replace(/[-_]/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase())
  : null;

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
  const dl = text.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('data: '));
  const raw = dl.length ? dl[dl.length - 1].slice(6) : text;
  const env = JSON.parse(raw);
  if (env.error) throw new Error(`${name}: JSONRPC ${env.error.code}: ${env.error.message}`);
  const r = env.result;
  if (r.isError) {
    const errText = (r.content ?? []).map((c) => c.text).filter(Boolean).join('\n');
    throw new Error(`${name}: tool error: ${errText.slice(0, 400)}`);
  }
  if (r.structuredContent) return r.structuredContent;
  const t = (r.content ?? []).map((c) => c.text).filter(Boolean).join('\n');
  try {
    return JSON.parse(t);
  } catch {
    return { _text: t };
  }
}

async function listTools() {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rid++, method: 'tools/list', params: {} }),
  });
  const text = await res.text();
  const dl = text.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('data: '));
  const env = JSON.parse(dl[dl.length - 1].slice(6));
  if (env.error) throw new Error(`tools/list: ${env.error.message}`);
  return env.result.tools;
}

// ---- grounding --------------------------------------------------------------

function byNameExact(items, nameField, wanted, what) {
  const hits = (items ?? []).filter(
    (x) => String(x[nameField] ?? '').toLowerCase() === wanted.toLowerCase()
  );
  if (hits.length !== 1) {
    console.error(
      `provision-orchestrator: could not uniquely ground ${what}="${wanted}" (found ${hits.length}). Candidates:`
    );
    for (const x of items ?? []) console.error(`  ${x.id}: ${x[nameField]}`);
    process.exit(2);
  }
  return hits[0];
}

function parseEnumMap(description) {
  // e.g. "Valid categories: 1=docs, 3=purpose, 8=behavior, ... 18=workflow."
  const map = {};
  for (const m of String(description).matchAll(/(\d+)=([a-z_]+)/g)) map[m[2]] = Number(m[1]);
  return map;
}

console.log(`provision-orchestrator: ${cfg.client.name} — agent "${AGENT_NAME}" in workspace ${WORKSPACE_ID}${DRY ? ' (DRY RUN)' : ''}`);

console.log('[ground] tools/list → create_prompt schema enums');
const tools = await listTools();
const createPromptTool = tools.find((t) => t.name === 'create_prompt');
if (!createPromptTool) {
  console.error('provision-orchestrator: create_prompt tool not found on the DevJock API.');
  process.exit(2);
}
const catMap = parseEnumMap(createPromptTool.inputSchema.properties.ai_prompt_category_id?.description);
const typeMap = parseEnumMap(createPromptTool.inputSchema.properties.type_id?.description);
for (const [what, map, key] of [
  ['prompt category "purpose"', catMap, 'purpose'],
  ['prompt category "workflow"', catMap, 'workflow'],
  ['prompt type "single_agent"', typeMap, 'single_agent'],
]) {
  if (!map[key]) {
    console.error(`provision-orchestrator: could not ground ${what} from the live schema. Map: ${JSON.stringify(map)}`);
    process.exit(2);
  }
}
const CAT_PURPOSE = catMap.purpose;
const CAT_WORKFLOW = catMap.workflow;
const TYPE_SINGLE_AGENT = typeMap.single_agent;
console.log(`[ground] purpose=${CAT_PURPOSE} workflow=${CAT_WORKFLOW} single_agent=${TYPE_SINGLE_AGENT}`);

console.log('[ground] ensure_context → lifecycle/status/label/model catalogs');
const ctxRes = await call('ensure_context', {});
const ctx = ctxRes.context ?? ctxRes;
const lifecycleCode = byNameExact(ctx.life_cycles, 'name', 'Code', 'lifecycle');
const statusOngoing = byNameExact(ctx.statuses, 'name', 'Ongoing', 'status');
const labelMaintainer = byNameExact(ctx.labels, 'name', 'maintainer', 'label');

let model;
if (MODEL_ID_OVERRIDE) {
  model = (ctx.available_ai_models ?? []).find((m) => m.id === MODEL_ID_OVERRIDE);
  if (!model) {
    console.error(`provision-orchestrator: --model-id ${MODEL_ID_OVERRIDE} not in the live catalog.`);
    process.exit(2);
  }
} else {
  const matches = (ctx.available_ai_models ?? []).filter((m) =>
    String(m.name ?? '').toLowerCase().includes(MODEL_QUERY.toLowerCase())
  );
  if (matches.length !== 1) {
    console.error(
      `provision-orchestrator: model query "${MODEL_QUERY}" matched ${matches.length} models — pass --model-id. Catalog:`
    );
    for (const m of ctx.available_ai_models ?? []) console.error(`  ${m.id}: ${m.name}`);
    process.exit(2);
  }
  model = matches[0];
}
console.log(
  `[ground] lifecycle Code=${lifecycleCode.id}, status Ongoing=${statusOngoing.id}, label maintainer=${labelMaintainer.id}, model ${model.id}=${model.name}`
);

console.log('[ground] list_workspaces → verify workspace');
const wsRes = await call('list_workspaces', { page_size: 200 });
const wsList = wsRes.items ?? wsRes.workspaces ?? [];
const ws = wsList.find((w) => Number(w.id) === WORKSPACE_ID);
if (!ws) {
  console.error(`provision-orchestrator: workspace ${WORKSPACE_ID} not found. Available:`);
  for (const w of wsList) console.error(`  ${w.id}: ${w.name}`);
  process.exit(2);
}
console.log(`[ground] workspace ${ws.id}: ${ws.name}`);

// ---- idempotency guard ------------------------------------------------------

const agentsRes = await call('list_agents', { workspace_id: WORKSPACE_ID, page_size: 200 });
const agentList = agentsRes.items ?? agentsRes.agents ?? [];
const existing = agentList.find((a) => a.name === AGENT_NAME);
if (existing) {
  console.error(
    `provision-orchestrator: agent "${AGENT_NAME}" already exists (id ${existing.id}) in workspace ${WORKSPACE_ID}. Nothing to do — update it via the DevJock UI or /agentic-engineer, or delete it first.`
  );
  process.exit(1);
}

// ---- prompt templates -------------------------------------------------------

const operators = (cfg.users ?? []).map((u) => `${u.name} <${u.email}>`).join(', ');
function renderTemplate(file, vars) {
  let t = readFileSync(resolve(repoRoot, 'scripts/devjock/prompts', file), 'utf8');
  for (const [k, v] of Object.entries(vars)) t = t.split(`{{${k}}}`).join(v);
  return t;
}
const templateVars = {
  CLIENT_NAME: cfg.client.name,
  PORTAL_NAME: cfg.portal.productName,
  OPERATORS: operators,
  CLIENT_BLURB: BLURB,
};
let purposeBody = renderTemplate('orchestrator-purpose.md', templateVars);
const workflowBody = renderTemplate('orchestrator-workflow.md', templateVars);
if (TYPE_KEY) {
  // Per-type agents get an explicit scope section: this is the access
  // boundary statement for the type. Tighten further per client with
  // /agentic-engineer (and attach only the tools this type may use).
  purposeBody +=
    `\n## Your Scope — ${TYPE_LABEL} only\n` +
    `You serve ONLY the ${TYPE_LABEL} team. Answer within the ${TYPE_LABEL} ` +
    `domain. If asked about matters outside it (other departments' data, ` +
    `administration, or anything your tools don't expose), say it is outside ` +
    `your scope and point the user to the right team or the portal admin — ` +
    `do not answer around your boundary.\n`;
}

if (DRY) {
  console.log('\n[dry] would create, in order:');
  console.log(`  1. create_prompt "${AGENT_NAME}-purpose"  (category ${CAT_PURPOSE}, type ${TYPE_SINGLE_AGENT}, sort 100, ${purposeBody.length} chars)`);
  console.log(`  2. create_prompt "${AGENT_NAME}-workflow" (category ${CAT_WORKFLOW}, type ${TYPE_SINGLE_AGENT}, sort 200, ${workflowBody.length} chars)`);
  console.log(`  3. create_agent  "${AGENT_NAME}" (model ${model.id}=${model.name}, ws ${WORKSPACE_ID}, both prompts)`);
  console.log(`  4. group "${GROUP_NAME}" (reuse if exists) + maintainer task (lifecycle ${lifecycleCode.id}, status ${statusOngoing.id}, label ${labelMaintainer.id})`);
  console.log('  5. set content_owner/maintained_by on agent + prompts; rename prompts to agent-{name}-{id}-{category} with YAML frontmatter');
  console.log(
    TYPE_KEY
      ? `  6. print the agent id to paste into /admin/user-types → "${TYPE_KEY}" (config untouched)`
      : '  6. write ids into client.config.json devjock.*'
  );
  process.exit(0);
}

// ---- create -----------------------------------------------------------------

console.log('[create] purpose prompt');
const purposeRes = await call('create_prompt', {
  name: `${AGENT_NAME}-purpose`,
  description: `Purpose/identity prompt for the ${cfg.client.name} ops orchestrator.`,
  prompt: purposeBody,
  workspace_ids: [WORKSPACE_ID],
  ai_prompt_category_id: CAT_PURPOSE,
  type_id: TYPE_SINGLE_AGENT,
  sort_order: 100,
  scope: 'workspace',
});
const purposeId = purposeRes.prompt_id ?? purposeRes.id;
if (!purposeId) throw new Error(`create_prompt(purpose) returned no id: ${JSON.stringify(purposeRes)}`);
console.log(`[create] purpose prompt id=${purposeId}`);

console.log('[create] workflow prompt');
const workflowRes = await call('create_prompt', {
  name: `${AGENT_NAME}-workflow`,
  description: `Workflow/instruction prompt for the ${cfg.client.name} ops orchestrator.`,
  prompt: workflowBody,
  workspace_ids: [WORKSPACE_ID],
  ai_prompt_category_id: CAT_WORKFLOW,
  type_id: TYPE_SINGLE_AGENT,
  sort_order: 200,
  scope: 'workspace',
});
const workflowId = workflowRes.prompt_id ?? workflowRes.id;
if (!workflowId) throw new Error(`create_prompt(workflow) returned no id: ${JSON.stringify(workflowRes)}`);
console.log(`[create] workflow prompt id=${workflowId}`);

console.log('[create] agent');
const agentRes = await call('create_agent', {
  name: AGENT_NAME,
  description: TYPE_KEY
    ? `${TYPE_LABEL}-scoped copilot for ${cfg.client.name} (user type "${TYPE_KEY}"), embedded in the ${cfg.portal.productName} /chat surface. Serves ONLY the ${TYPE_LABEL} team; its prompt stack + attached tools are the type's access boundary.`
    : `Operations copilot for ${cfg.client.name}, embedded in the ${cfg.portal.productName} /chat surface. Grounded Q&A + reasoning; portal MCP tools attached after deploy (sync-mcp-tools --attach).`,
  workspace_ids: [WORKSPACE_ID],
  ai_model_id: model.id,
  prompt_ids: [purposeId, workflowId],
  category: 'agent',
  scope: 'workspace',
});
const agentId = agentRes.agent_id ?? agentRes.id;
if (!agentId) throw new Error(`create_agent returned no id: ${JSON.stringify(agentRes)}`);
console.log(`[create] agent id=${agentId}`);

console.log('[create] ai: Agentic Infrastructure group (reuse if present)');
const groupsRes = await call('list_groups', { workspace_id: WORKSPACE_ID, page_size: 200 });
const groupList = groupsRes.items ?? groupsRes.groups ?? [];
let group = groupList.find((g) => g.name === GROUP_NAME);
if (!group) {
  const groupRes = await call('create_group', {
    name: GROUP_NAME,
    workspace_id: WORKSPACE_ID,
    description:
      'Maintainer-of-record tasks for AI agents, prompts, and MCP servers serving this workspace — kept off the client business board.',
  });
  group = { id: groupRes.group_id ?? groupRes.id, name: GROUP_NAME };
}
console.log(`[create] group id=${group.id}`);

console.log('[create] maintainer-of-record task');
const canonicalAgent = `agent-${AGENT_NAME}-${agentId}`;
const taskRes = await call('create_task', {
  workspace_id: WORKSPACE_ID,
  title: `${canonicalAgent} — maintainer`,
  description: `Maintainer-of-record for DevJock agent ${agentId} (${AGENT_NAME}) and its prompt stack (${purposeId} purpose, ${workflowId} workflow). Owns prompt/content changes; provisioning + change history lands here as blog posts.`,
  lifecycle_id: lifecycleCode.id,
  status_id: statusOngoing.id,
  label_id: labelMaintainer.id,
  group_id: group.id,
});
const todoId = taskRes.task_id ?? taskRes.todo_id ?? taskRes.id;
if (!todoId) throw new Error(`create_task returned no id: ${JSON.stringify(taskRes)}`);
// 'workspaceId-todoId' format; tolerate an API that already returns it composed.
const taskRef = String(todoId).includes('-') ? String(todoId) : `${WORKSPACE_ID}-${todoId}`;
console.log(`[create] maintainer task ${taskRef}`);

console.log('[canon] owner/maintainer on agent + prompts; canonical prompt names + frontmatter');
await call('update_agent', {
  agent_id: agentId,
  content_owner_task_id: taskRef,
  maintained_by_task_id: taskRef,
});

const taskUrl = `https://www.devjock.ai/tasks/${taskRef}`;
const frontmatter = (categoryName, promptDesc) =>
  ['```yaml', `name: ${canonicalAgent}-${categoryName}`, `description: ${promptDesc}`, `content-owner-task: "[${taskRef}: ${canonicalAgent} — maintainer](${taskUrl})"`, '```', ''].join('\n');

await call('update_prompt', {
  prompt_id: purposeId,
  name: `${canonicalAgent}-purpose`,
  prompt: frontmatter('purpose', `Purpose/identity prompt for agent ${agentId} (${AGENT_NAME}), the ${cfg.client.name} operations copilot.`) + '\n' + purposeBody,
  content_owner_task_id: taskRef,
  maintained_by_task_id: taskRef,
});
await call('update_prompt', {
  prompt_id: workflowId,
  name: `${canonicalAgent}-workflow`,
  prompt: frontmatter('workflow', `Workflow/instruction prompt for agent ${agentId} (${AGENT_NAME}).`) + '\n' + workflowBody,
  content_owner_task_id: taskRef,
  maintained_by_task_id: taskRef,
});
console.log('[canon] done');

console.log('[log] provisioning blog post on the maintainer task');
await call('create_blog_post', {
  task_id: taskRef,
  blog_post: `**Provisioned by scripts/devjock/provision-orchestrator.mjs**\n\nAgent: ${agentId} (${AGENT_NAME}), model ${model.id} (${model.name})\nPrompts: ${purposeId} (purpose, sort 100) + ${workflowId} (workflow, sort 200), type single_agent\nGroup: ${group.id} (${GROUP_NAME})\nAll ids grounded live (create_prompt schema enums + ensure_context catalogs).\nNext: set DEVJOCK_ORCHESTRATOR_AGENT_ID=${agentId} in the portal env; after deploy, sync-mcp-tools --attach.`,
});

// ---- write ids back into client.config.json (portal-default mode only) -----

if (!TYPE_KEY) {
  cfg.devjock = {
    ...(cfg.devjock ?? {}),
    workspaceId: WORKSPACE_ID,
    orchestratorAgentId: agentId,
    maintainerTaskId: taskRef,
  };
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  console.log('[config] client.config.json devjock.* updated');
} else {
  console.log('[config] type mode — client.config.json untouched (the agent id belongs on the user_types row)');
}

// ---- optional smoke ---------------------------------------------------------

if (SMOKE) {
  console.log('[smoke] chat_with_ai …');
  const smoke = await call('chat_with_ai', {
    workspace_id: WORKSPACE_ID,
    agent_id: agentId,
    message: 'Briefly: who are you and who do you serve? Do you currently have live data tools?',
    new_chat: 1,
    insert_user_context: 0,
    chat_session_name: `${AGENT_NAME} provisioning smoke`,
  });
  const reply = smoke.message ?? smoke._text ?? JSON.stringify(smoke).slice(0, 400);
  console.log(`[smoke] reply: ${String(reply).slice(0, 500)}`);
}

const nextSteps = TYPE_KEY
  ? `Next steps (per-type agent):
  1. /admin/user-types → type "${TYPE_KEY}" → set DevJock agent id = ${agentId}
     → Save. Members of the type now chat with this agent.
  2. Refine the prompt stack with the /agentic-engineer skill — the scope
     section is a grounded starting point, not the final boundary. Attach
     ONLY the tools this type may use (update_agent add_tool_ids after the
     portal is deployed; never attach another type's tools).`
  : `Next steps:
  1. Portal env (local + prod): DEVJOCK_PLATFORM_WORKSPACE_ID=${WORKSPACE_ID}
                                DEVJOCK_ORCHESTRATOR_AGENT_ID=${agentId}
     then reload (pm2 reload / restart dev) → /chat goes live.
  2. Refine the prompt stack with the /agentic-engineer skill once
     the client's business model is documented — the templates are a grounded
     starting point, not the final voice.
  3. After the portal is publicly deployed:
     - DevJock admin UI → workspace-scoped bearer credential for the portal's
       MCP server = the portal's ${cfg.mcpBearerEnvVar} value (MANUAL — no API).
     - node scripts/devjock/sync-mcp-tools.mjs --attach --log`;

console.log(`
================ provision-orchestrator: DONE ================
  Agent:      ${agentId}  ${AGENT_NAME}  (model ${model.name})
  Prompts:    ${purposeId} purpose / ${workflowId} workflow
  Maintainer: task ${taskRef} in group ${group.id} "${GROUP_NAME}"

${nextSteps}
`);
