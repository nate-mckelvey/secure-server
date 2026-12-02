# Builder MCP

How builders work on the portal server from an MCP client such as Claude Code or Claude Desktop.

The builders are a small named group: founders, plus users with role **Builder**. They reach the server through one MCP endpoint, `/api/mcp/builder`, using a **personal key**.

## Why a personal key

Every action should be tied to a real person. A builder key belongs to exactly one user, so:

- every call made with it writes a `builder_mcp.tool_call` row to `audit_log` under that person. The row records the tool name and argument names, but not the argument values;
- it stops working as soon as the owner is demoted from Builder, is soft-deleted, has the key revoked, or the key expires after 90 days. Nobody has to remember to revoke it;
- a revoked, expired or demoted key that is still being used writes a `builder_mcp.auth_denied` security event.

This endpoint is separate from `/api/mcp`. That one is the optional AI provider's (DevJock's) callback into the portal and runs on one shared token, `CLIENT_MCP_BEARER_TOKEN`.

## Getting a key

1. A founder sets the person's role to **Builder** at `/admin/users`.
2. The founder opens `/admin/builder-keys`, picks the person, gives the key a label (for example "Alex — Claude Code laptop"), and clicks **Issue key**.
3. The token (`psb_…`) is shown **once**. Hand it to the builder over a secure channel. Never commit it.

## Connecting

Claude Code:

```bash
claude mcp add --transport http portal-builder https://portal.example.com/api/mcp/builder --header "Authorization: Bearer psb_YOUR_KEY"
```

If the server is only reachable on a private network or VPN, connect to it first and use the internal hostname.

## Tools

| Tool                 | Read/write   | What it does                                                                                                                                                                                             |
| -------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `whoami`             | read         | The key's owner, role and key id                                                                                                                                                                         |
| `workflows_list`     | read         | Every workflow and the departments that see it                                                                                                                                                           |
| `workflow_promote`   | write (held) | Requests that a workflow go live at a stage. Someone else must approve it in `/admin/approvals` (see [workflow-packages.md](workflow-packages.md)).                                                      |
| `workflow_demote`    | write        | Takes a workflow out of live use immediately.                                                                                                                                                            |
| `feedback_list`      | read         | Feedback from the workflow pages, with per-workflow counts. The initiative owner triages it in `/admin/workflow-feedback`.                                                                               |
| `workflow_tests_run` | read         | Runs a packaged workflow's frozen test cases on the deployed code (see [workflow-packages.md](workflow-packages.md)).                                                                                    |
| `crons_list`         | read         | Every cron: schedule, blast radius, health, next tick, last run                                                                                                                                          |
| `cron_run_now`       | write        | Runs a cron now. It uses the same lock as the scheduler, and high-blast-radius crons need `confirm` set to the cron name (the same rule as the admin page). Audited as `builder_mcp.cron.trigger-now.*`. |
| `cron_pause`         | write        | Stops a cron ticking (within 60s) until resumed or reset.                                                                                                                                                |
| `cron_resume`        | write        | Resumes a paused cron. Any schedule change is kept.                                                                                                                                                      |
| `cron_reschedule`    | write        | Changes a cron's schedule and, optionally, its timezone. Uses a 5-field expression and can't run more often than every 5 minutes.                                                                        |
| `cron_reset`         | write        | Removes every runtime change so the cron runs exactly as written in code.                                                                                                                                |
| `agents_list`        | read         | Agents in the portal's AI agent workspace                                                                                                                                                                |
| `agent_read`         | read         | One agent's live config: model, prompts, tools                                                                                                                                                           |
| `agent_chat`         | write        | Talks to an agent. Pass `conversation_id` to continue a conversation. Each run is charged to you in `agent_invocations` and limited by the spend ceiling.                                                |

Agents are reached through the portal's single `AgentProvider` (`packages/shared/src/ai-provider.ts`), behind the portal-wide AI switch. **AI is off by default** (`AI_PROVIDER` unset or `none`), so `agents_list`, `agent_read` and `agent_chat` report that no provider is configured. With `AI_PROVIDER=devjock` and DevJock credentials set, they reach your DevJock workspace (see [devjock-orchestrator.md](devjock-orchestrator.md)).

## Cron changes

Crons are still **defined** in code (`packages/shared/src/scheduled-cron-jobs.ts`), so adding a new cron is a PR. The four cron-changing tools can only change crons that already exist there.

- Each change is saved to `scheduled_cron_overrides`. The scheduler re-reads that table every 60 seconds and applies the change.
- A change that brings a cron back to its code values deletes the saved row instead of keeping it.
- Every change needs a `reason`, which is stored with the change and written to the audit log as `builder_mcp.cron.override.*` together with the before and after state.
- High-blast-radius crons also need `confirm` set to the cron name, for any change.
- `/admin/scheduler-crons` marks each cron that has a change ("override", with the reason on hover) and shows paused crons as **paused**.
- If the database can't be read, the scheduler keeps whatever it is currently running. It doesn't drop crons or undo changes because one read failed.

## Not yet

- **Changing workflows.** Workflows are written in git: open a PR, and the deploy publishes it. Their test cases run in CI as the release gate, and `workflow_tests_run` runs them on the server. Going live is `workflow_promote` plus a second person's sign-off.
- **Attaching tools to agents.** This will be a held write that goes through the approvals queue.
