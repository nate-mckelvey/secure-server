# DevJock orchestrator (optional AI)

> **Off by default.** Every AI call goes through the portal-wide switch `AI_PROVIDER` (`packages/shared/src/ai-provider.ts`). Unset or `none` means DevJock is never called: chat, session titles, builder MCP agent tools, drift checks and billing lookups all go dormant, and the rest of the portal works normally. Set `AI_PROVIDER=devjock` with your own DevJock credentials to turn it on. The rest of this document describes how the orchestrator works once it is switched on.

[DevJock](https://devjock.com) is the AI agent platform the portal's optional
orchestrator runs on. The portal's `/chat` surface calls DevJock
`chat_with_agent` once per user turn (`apps/web/app/chat/actions.ts` →
`@client/shared` DevJock client), resuming the DevJock chat thread across
turns via `chat_sessions.devjock_chat_id`. Every call is ledgered to
`agent_invocations` and bounded by the agent's spend ceiling
(`client.config.json` → `spendCeilings`).

## Provisioning the agent

You need your own DevJock workspace (create it in DevJock) and a DevJock
bearer token. `scripts/devjock/provision-orchestrator.mjs` then provisions
the orchestrator:

```bash
DEVJOCK_BEARER_TOKEN=… node scripts/devjock/provision-orchestrator.mjs --workspace <workspace-id> --smoke
```

It resolves every id it uses live on each run (prompt category and type ids
from the live `create_prompt` schema, model / lifecycle / status / label ids
by name from DevJock's catalogs, the workspace via `list_workspaces`), and
fails with the candidates printed rather than guessing. It creates:

| What               | Detail                                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Prompt stack       | purpose (sort 100) + workflow (sort 200) prompts from `scripts/devjock/prompts/*.md`, renamed `agent-{name}-{id}-{category}` |
| Orchestrator agent | `<slug>-ops-orchestrator`, category `agent`, scope `workspace`, model `claude-sonnet-latest` unless `--model` says otherwise |
| Group              | `ai: Agentic Infrastructure` (reused if it exists)                                                                           |
| Maintainer task    | `agent-<name>-<id> — maintainer`, set as both `content_owner_task` and `maintained_by_task` on the agent and both prompts    |

It writes the resulting ids into `client.config.json` (`devjock.workspaceId`,
`orchestratorAgentId`, `maintainerTaskId`). `--dry` prints the plan without
writing; `--type <key>` provisions a per-department agent instead (see
[NEW-CLIENT-PORTAL-SOP.md](../NEW-CLIENT-PORTAL-SOP.md) step 20). The prompt
templates are a starting point — refine them for your business afterwards.

## Env wiring (secrets in `.env.local` / production env, never committed)

```
AI_PROVIDER=devjock
DEVJOCK_BEARER_TOKEN=…                         # DevJock API bearer (from your password manager)
DEVJOCK_PLATFORM_WORKSPACE_ID=<workspace-id>
DEVJOCK_ORCHESTRATOR_AGENT_ID=<agent-id>
```

With these set, `/chat` returns live orchestrator replies; with the agent id
unset it returns a graceful stub. Who may open `/chat` is
`chat.enabledForRoles` in `client.config.json` (founders only by default).
The other DevJock variables (refresh token, API URLs, session-title agent)
are documented in `.env.example`; see also
[runbooks/chat-session-titles.md](runbooks/chat-session-titles.md).

## How DevJock reaches the portal's tools

The orchestrator runs in **DevJock's cloud**. When it invokes a tool, DevJock
makes an outbound HTTPS call to a **remote MCP server** — the portal's
`/api/mcp`. The data flow for a live-data question is:

```
portal /chat → DevJock chat_with_agent(<workspace-id>, <agent-id>)
                     │  agent decides to call a tool
                     ▼
        DevJock → HTTPS → https://portal.example.com/api/mcp   (bearer credential)
                     │  JSON-RPC tools/call
                     ▼
        portal registry (apps/web/lib/mcp) → handler → your integration
```

**The portal `/api/mcp` is an extensible registry** (`apps/web/lib/mcp/`):
`manifest.ts` is the single source of truth for the tool schemas, and each
integration is a handler module. The shipped tools are `web_fetch`
(SSRF-guarded, gated by `ENABLE_AGENT_WEB_FETCH`), `get_my_usage`,
`get_my_requests` and `propose_revision` (which only files a held proposal in
`/admin/approvals` — see [approvals-held-state.md](approvals-held-state.md)).
**Adding a new tool = a manifest spec + a handler + a dispatch case**, then
regenerate `mcp-manifest.json` and run the sync (below). Handlers must fail
closed: return `not_connected` / `auth_failed` when a credential is missing,
never a made-up result.

### DevJock side

| What                    | Value                                                                                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP server              | `ClientPortal` (scope workspace) at `https://portal.example.com/api/mcp`. The setup CLI renames it from `devjock.mcpServerName`.                                                         |
| Tools                   | one record per portal tool, named `ws<workspace-id>__ClientPortal__<tool>`                                                                                                               |
| Attached to the agent   | **Only after a public deploy.** DevJock's cloud can't reach `localhost`; attaching while the portal is local-only makes every tool call fail.                                            |
| Auth (DevJock → portal) | a **workspace-scoped bearer credential** whose value is the portal's `CLIENT_MCP_BEARER_TOKEN`, configured in the **DevJock admin UI** on the MCP server. There is no API for this step. |

### The "update with each new tool" operation

`scripts/devjock/sync-mcp-tools.mjs` reads `apps/web/mcp-manifest.json` and
idempotently creates or updates the DevJock server and tool records. It reads
`DEVJOCK_BEARER_TOKEN`, `DEVJOCK_WORKSPACE_ID` and (for `--attach`)
`DEVJOCK_ORCHESTRATOR_AGENT_ID` from the environment:

```bash
pnpm --filter @client/web tsx scripts/dump-mcp-manifest.mts  # regenerate the manifest
node scripts/devjock/sync-mcp-tools.mjs            # create/update tools (detached)
node scripts/devjock/sync-mcp-tools.mjs --attach   # AFTER deploy + credential: attach to the orchestrator
```

The script hides the portal's plumbing args (`chat_session_id`,
`agent_template_id`) from the agent-facing schema — except where a tool lists
the arg as required (the identity-scoped portal tools require
`chat_session_id`; the agent reads its value from the `[portal-context]` line
the chat loop prepends to every forwarded message). With `--log` and
`DEVJOCK_MAINTAINER_TASK` set, it posts a summary on the maintainer task;
`--dry` prints the changes without writing.

### Post-deploy auto-attach

The Deploy Production workflow runs `sync-mcp-tools.mjs --attach` as a
best-effort step after a verified deploy, **when the `DEVJOCK_BEARER_TOKEN`
repo secret is set**. DevJock bearers are short-lived, so a static repo
secret goes stale; the step then warns without failing the deploy, and the
commands above remain the manual path (mint a fresh bearer first). The
workspace-scoped bearer credential (DevJock → portal auth) is always set by
hand in the DevJock admin UI.

### Go-live sequence (after the portal is deployed at your domain)

1. In the DevJock admin UI: add the **workspace-scoped bearer credential** for
   the portal's MCP server = the portal's `CLIENT_MCP_BEARER_TOKEN`.
2. `node scripts/devjock/sync-mcp-tools.mjs --attach` → attaches the tools to
   the orchestrator.
3. Ask the orchestrator something that needs a tool in `/chat` (for example
   to fetch a URL) → it calls the tool → the call appears in
   `/admin/agent-invocations`. `scripts/smoke-mcp.mts` can also probe
   `/api/mcp` directly with the bearer.
4. Pin the agent's expected config so the weekly drift check can catch silent
   platform-side changes: see
   [runbooks/config-drift-check.md](runbooks/config-drift-check.md).
