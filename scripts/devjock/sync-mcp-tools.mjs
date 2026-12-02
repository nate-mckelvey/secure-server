/**
 * scripts/devjock/sync-mcp-tools.mjs
 *
 * [CLIENT] Idempotently register the portal's MCP server + tools in DevJock
 * (your workspace) from the portal's own tool manifest. THIS is the "update with
 * each new API" operation:
 *
 *   1. add the new tool(s) to apps/web/lib/mcp/manifest.ts + a handler,
 *   2. `pnpm --filter @client/web tsx scripts/dump-mcp-manifest.mts` (regen JSON),
 *   3. run this script → it creates/updates the matching DevJock tool records,
 *   4. re-run with `--attach` (after the portal is deployed + credential set)
 *      to wire the new tools onto the orchestrator agent.
 *
 * Auth: reads DEVJOCK_BEARER_TOKEN from the environment (never hardcoded).
 * Target: DEVJOCK_WORKSPACE_ID (required), DEVJOCK_ORCHESTRATOR_AGENT_ID (for
 *   --attach) and DEVJOCK_MAINTAINER_TASK (for --log), all from the environment.
 *   Local run:  $env:DEVJOCK_BEARER_TOKEN = <token>; node scripts/devjock/sync-mcp-tools.mjs
 *
 * Flags:
 *   --attach   after syncing tools, attach them to the orchestrator agent (only meaningful
 *              once the portal is publicly reachable + the DevJock credential is
 *              configured — else the agent's tool calls will fail).
 *   --log      post a summary blog entry on the maintainer task (DEVJOCK_MAINTAINER_TASK).
 *   --dry      print what would change without writing.
 *
 * DevJock's remote-MCP model (grounded via /agentic-engineer):
 *   - MCP servers + tools are created via create_mcp_server / create_tool.
 *   - Tool internal name convention: ws{ws}__{Server}__{remote_tool_name}.
 *     The suffix (remote_tool_name) MUST match the portal's tools/list name.
 *   - No auto-discovery: each tool is an explicit record with its JSON schema.
 *   - Auth to the remote server is a SEPARATE workspace-scoped CREDENTIAL,
 *     configured in the DevJock admin UI (no MCP tool for it) — see docs.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const API_URL = process.env.DEVJOCK_API_URL ?? 'https://tasks-mcp.devjock.com/mcp/';
const WORKSPACE_ID = Number(process.env.DEVJOCK_WORKSPACE_ID);
const SERVER_NAME = 'ClientPortal';
const SERVER_URL = process.env.DEVJOCK_MCP_SERVER_URL ?? 'https://portal.example.com/api/mcp';
const AGENT_ID = Number(process.env.DEVJOCK_ORCHESTRATOR_AGENT_ID);
const MAINTAINER_TASK = process.env.DEVJOCK_MAINTAINER_TASK;
// Connection plumbing args the portal handles itself — hide from the agent
// UNLESS a tool lists the arg as REQUIRED (R5: the identity-scoped portal
// tools require chat_session_id — the agent reads it from the
// [portal-context] line the chat loop prepends to every message).
const HIDDEN_ARGS = new Set(['chat_session_id', 'agent_template_id']);

const TOKEN = process.env.DEVJOCK_BEARER_TOKEN;
if (!TOKEN) {
  console.error('sync-mcp-tools: DEVJOCK_BEARER_TOKEN is not set in the environment.');
  process.exit(2);
}
const ATTACH = process.argv.includes('--attach');
const LOG = process.argv.includes('--log');
const DRY = process.argv.includes('--dry');
if (!Number.isInteger(WORKSPACE_ID) || WORKSPACE_ID <= 0) {
  console.error('sync-mcp-tools: set DEVJOCK_WORKSPACE_ID to your DevJock workspace id.');
  process.exit(2);
}
if (ATTACH && (!Number.isInteger(AGENT_ID) || AGENT_ID <= 0)) {
  console.error('sync-mcp-tools: --attach needs DEVJOCK_ORCHESTRATOR_AGENT_ID.');
  process.exit(2);
}
if (LOG && !MAINTAINER_TASK) {
  console.error('sync-mcp-tools: --log needs DEVJOCK_MAINTAINER_TASK.');
  process.exit(2);
}

let rid = 1;
async function call(name, args) {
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
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP_${res.status}: ${text.slice(0, 300)}`);
  const dl = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('data: '));
  const raw = dl.length ? dl[dl.length - 1].slice(6) : text;
  const env = JSON.parse(raw);
  if (env.error) throw new Error(`JSONRPC ${env.error.code}: ${env.error.message}`);
  const r = env.result;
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

const titleCase = (s) =>
  s
    .split('_')
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');

/** Strip the portal's plumbing args from an inputSchema before exposing to the agent. */
function agentFacingSchema(inputSchema) {
  const required = inputSchema.required ?? [];
  const properties = {};
  for (const [k, v] of Object.entries(inputSchema.properties ?? {})) {
    if (!HIDDEN_ARGS.has(k) || required.includes(k)) properties[k] = v;
  }
  return { type: 'object', properties, required };
}

async function main() {
  const manifestPath = fileURLToPath(new URL('../../apps/web/mcp-manifest.json', import.meta.url));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const tools = manifest.tools ?? [];
  console.log(`[sync] manifest: ${tools.length} tools from ${manifestPath}`);
  console.log(
    `[sync] target: workspace ${WORKSPACE_ID}, server "${SERVER_NAME}" @ ${SERVER_URL}${DRY ? '  (DRY RUN)' : ''}`
  );

  // 1) Ensure the MCP server (workspace-scoped).
  const existingServers = await call('list_mcp_servers', {
    scope: 'workspace',
    workspace_id: WORKSPACE_ID,
    page_size: 100,
  });
  const serverList = existingServers.items ?? existingServers.servers ?? [];
  let server = serverList.find((s) => s.name === SERVER_NAME);
  if (!server) {
    console.log(`[sync] server "${SERVER_NAME}" not found — creating`);
    if (!DRY) {
      const created = await call('create_mcp_server', {
        name: SERVER_NAME,
        url: SERVER_URL,
        scope: 'workspace',
        workspace_id: WORKSPACE_ID,
        description:
          'Example Client portal MCP server. Exposes the portal tools to the ops orchestrator agent. Auth: workspace-scoped bearer credential (configured in the DevJock admin UI).',
      });
      server = { id: created.mcp_server_id ?? created.id ?? created.created_id, name: SERVER_NAME };
    } else {
      server = { id: '(dry)', name: SERVER_NAME };
    }
  }
  console.log(`[sync] server id=${server.id}`);

  // 2) Ensure each tool.
  const existingTools = await call('list_tools', {
    workspace_id: WORKSPACE_ID,
    mcp_server_id: server.id,
    page_size: 200,
  });
  const toolList = existingTools.items ?? existingTools.tools ?? [];
  const byName = new Map(toolList.map((t) => [t.name, t]));
  const attachIds = [];

  for (const spec of tools) {
    const immutable = `ws${WORKSPACE_ID}__${SERVER_NAME}__${spec.name}`;
    const parameters = JSON.stringify(agentFacingSchema(spec.inputSchema));
    const existing = byName.get(immutable);
    if (existing) {
      console.log(`[sync]   update tool ${immutable} (id=${existing.id})`);
      if (!DRY) {
        await call('update_tool', {
          tool_id: existing.id,
          display_name: titleCase(spec.name),
          description: spec.description,
          parameters,
          active: true,
        });
      }
      attachIds.push(existing.id);
    } else {
      console.log(`[sync]   create tool ${immutable}`);
      if (!DRY) {
        const created = await call('create_tool', {
          immutable_name_for_ai: immutable,
          display_name: titleCase(spec.name),
          scope: 'workspace',
          workspace_id: WORKSPACE_ID,
          mcp_server_id: server.id,
          description: spec.description,
          parameters,
        });
        attachIds.push(created.tool_id ?? created.id ?? created.created_id);
      }
    }
  }
  console.log(`[sync] tools synced: ${attachIds.length}`);

  // 3) Attach to the agent (opt-in — only after deploy + credential).
  if (ATTACH && !DRY) {
    await call('update_agent_blueprint', { agent_id: AGENT_ID, add_tool_ids: attachIds });
    console.log(`[sync] attached ${attachIds.length} tools to agent ${AGENT_ID}`);
  } else if (ATTACH) {
    console.log('[sync] (dry) would attach to agent ' + AGENT_ID);
  } else {
    console.log(
      '[sync] tools left DETACHED from the orchestrator agent (re-run with --attach after deploy + credential).'
    );
  }

  // 4) Optional maintainer-task log.
  if (LOG && !DRY) {
    await call('create_blog_post', {
      task_id: MAINTAINER_TASK,
      blog_post: `**MCP tool sync**\n\nServer: ${SERVER_NAME} (id ${server.id}) @ ${SERVER_URL}\nTools synced: ${tools.map((t) => t.name).join(', ')}\nAttached to agent ${AGENT_ID}: ${ATTACH ? 'yes' : 'no (detached — pending deploy + credential)'}`,
    });
    console.log('[sync] logged to maintainer task ' + MAINTAINER_TASK);
  }

  console.log('[sync] done.');
}

main().catch((err) => {
  console.error('[sync] FAILED', err.message);
  process.exit(1);
});
