# Config-drift tripwire (weekly DevJock agent config check)

The portal's agent behavior lives in DevJock — its model, its attached tools,
its prompt stack — none of which repo CI can see. A silent platform-side change
(a model-catalog migration, a detached prompt, a rogue tool) degrades the agent
without any deploy. This tripwire catches that class: the operator **pins**
what each agent is expected to look like, and a weekly cron diffs the pins
against the live config and alerts on drift.

This only matters when AI is on (`AI_PROVIDER=devjock`). With AI off there is
nothing in DevJock to drift.

## Where the expected config lives

`client.config.json` → `devjock.expectedAgents[]` — next to the portal's
DevJock identity (`devjock.workspaceId`, `devjock.orchestratorAgentId`; see
[`docs/devjock-orchestrator.md`](../devjock-orchestrator.md)). It ships empty.
Each entry looks like this (example values — the pin script fills in your
real agent, prompt and tool ids):

```json
{
  "agentId": 1001,
  "slug": "client-ops-orchestrator",
  "expectedModelName": "claude-sonnet-latest",
  "expectedPromptIds": [2001, 2002],
  "expectedToolNames": ["ClientPortal__<tool-name>"],
  "requiredPromptMarkers": [{ "promptId": 2001, "markers": ["## Your Scope"] }]
}
```

`requiredPromptMarkers` is optional and **hand-curated**: load-bearing
substrings the prompt body must contain verbatim (stable section headers or
contract phrases). The pin script never auto-derives markers and preserves
existing ones on re-pin.

Why a JSON pin and not a hardcoded registry in code: the repo
cannot hardcode agent ids — every install provisions its own orchestrator
(env-resolved via `DEVJOCK_ORCHESTRATOR_AGENT_ID`) plus optional per-user-type
agents (`user_types.devjock_agent_id`). The pins live per install, in the file
that already carries that install's provisioned identity.

## How an operator pins (after provisioning, and after every sanctioned change)

```bash
# Pins the provisioned orchestrator (devjock.orchestratorAgentId) by default;
# add per-user-type agents with --agent (ids live on /admin/user-types).
DEVJOCK_BEARER_TOKEN=… node scripts/devjock/pin-expected-config.mjs \
  [--agent <agent-id>]... [--no-defaults] [--dry]
```

The script reads the LIVE config via `read_agent_blueprint` (same MCP endpoint + bearer
the portal chat uses) and writes the pin. **Commit the resulting
client.config.json change** — a pin is a code-reviewed artifact. A sanctioned
model/tool/prompt change is a re-pin in the same working session, so a mystery
alarm always means unsanctioned drift.

## The cron

- **Name / schedule:** `config-drift-check`, Mon 08:00 ET
  (`packages/shared/src/scheduled-cron-jobs.ts`); handler at
  `packages/scheduler-jobs/src/handlers/config-drift-check.ts`; differ +
  loader at `packages/shared/src/config-drift/`.
- **Dormant by default:** registers but does nothing until
  `ENABLE_CONFIG_DRIFT_CHECK=1` is set in production's `.env.production`
  (push it and restart PM2 per
  [`secret-rotation.md` §2](./secret-rotation.md#2-standard-push-pattern-file-based)).
  Reversible by unsetting the flag.
- **Drift kinds:** `model_mismatch`, `tool_detached`, `tool_added`,
  `prompt_detached`, `prompt_marker_missing` — alertable.
  `agent_unreadable` / `prompt_unreadable` are reachability noise (DevJock
  down ≠ drift): audit-row visibility only, never an alert.
- **On drift:** exactly ONE alert email (to `CONFIG_DRIFT_ALERT_EMAIL`, else
  `SECURITY_ALERT_TO_EMAIL`) + ONE Sentry capture (`area:
config_drift_check`) + ONE `cron.config_drift_check.drift_detected` audit
  row. Email degrades cleanly when the provider is dormant (recorded in the
  audit row, never thrown).
- **All-green:** one quiet `cron.config_drift_check.completed` audit row, no
  email. `nothing_pinned` is a valid outcome on a fresh install.
- **Unpinned visibility:** active agents with no pin (the env-resolved
  orchestrator + active `user_types.devjock_agent_id` rows) are listed in the
  audit row + a warn log — never emailed — so an unpinned fleet stays visible
  without being noisy.

## Triage on an alert

1. Open the DevJock console for the named agent; compare against the pin.
2. If DevJock changed it (platform migration, console edit): decide whether
   to restore the agent (`update_agent_blueprint`) or accept the change and re-pin.
3. If the pin is stale (someone changed the agent deliberately without
   re-pinning): re-pin + commit.
4. Manual re-run without waiting a week: /admin/scheduler-crons →
   `config-drift-check` → trigger now (blast radius: low — internal alert
   email only).
