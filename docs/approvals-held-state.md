# Approvals — the held-state doctrine

This document is the SOP for the two-person approval queue backed by the `pending_actions` table and surfaced at
`/admin/approvals`.

## The doctrine

**Preview → confirm → nothing executes unapproved.**

1. **Propose (held).** A producer — an agent tool, an automation, or a
   human-driven flow — describes what it wants to do and writes ONE row via
   `createPendingAction()` (`packages/db/src/pending-actions.ts`), status
   `pending`. The proposal is a _description_ of the action
   (`proposal_json`), never the action itself. Producing has zero side
   effects beyond the row.
2. **Human review.** A founder (or, for workflow promotions, an admin or the
   workflow's process owner) reviews the queue at `/admin/approvals`.
   Approve or reject **requires a free-form reason**; the decision writes an
   `admin.pending_action_approve` / `admin.pending_action_reject` audit row.
3. **Two-person rule.** The approver may never be the proposer. The UI
   hides the buttons, the action layer refuses, and the database CHECK
   constraint rejects the write — three independent layers.
4. **Execution.** Only an `approved` row may ever be acted on. The one
   action type that executes is `workflow.promote`: approving it writes
   the `workflow_releases` row and marks it `executed` in the same step.
   Every other action type parks at `approved` for a human to carry out —
   the queue guarantees _nothing runs unapproved_.

## Database-enforced lifecycle (migration 0003)

`pending_actions` carries three CHECK constraints (proven by
`packages/db/src/pending-actions-constraints.integration.test.ts`):

| Constraint                                 | Enforces                                                                               |
| ------------------------------------------ | -------------------------------------------------------------------------------------- |
| `pending_actions_proposer_ne_approver_chk` | approver ≠ proposer (NULL approver passes — pending rows / self-cancel)                |
| `pending_actions_decided_reason_chk`       | decided rows (approved/rejected/cancelled/executed) carry a non-empty reason           |
| `pending_actions_decided_approver_chk`     | approved/rejected/executed rows record an approver (cancelled exempt: self-withdrawal) |

## Producers

| action_type              | Producer                            | proposal_json shape                                                                                                                                                                                                                  |
| ------------------------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent.propose_revision` | `propose_revision` MCP tool         | `{target, summary, proposedContent, context}` — see `apps/web/lib/mcp/handlers/`                                                                                                                                                     |
| `workflow.promote`       | `workflow_promote` builder MCP tool | `{workflowKey, toStage, version, reason, testReport}`. Decidable by founders, admins and the workflow's process owner (not only founders); **approval executes at once**, writing `workflow_releases` and marking the row `executed` |

Adding a producer: call `createPendingAction()` with a new `action_type`,
add it to `KNOWN_PENDING_ACTION_TYPES`, and document the payload shape in
the table above. Producers must treat `{ok:false}` as a degraded-but-safe
outcome (the proposal was not recorded — tell the caller, do NOT act
directly).

## Relationship to other writes

Any future feature that lets an agent or integration change something outside
the portal should follow the same doctrine: preview → confirm → keep the prior
version → allow rollback, and never delete. Route the _write_ through a
`propose_*` tool into this queue; reads stay free.
