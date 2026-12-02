# Workflow packages

The unit of ownership for a workflow is the **workflow package**, not the code. Each package lives in git at `packages/workflows/definitions/<key>/`:

| File            | Holds                                                                                                                                                                                                            |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest.json` | Who may run it (`departments`), owners, every data source with its sensitivity tier, whether it writes to a system of record or reads outside content, the AI it uses, expected cost per run, `version`, `stage` |
| `SOP.md`        | The written procedure, as your team actually does it                                                                                                                                                             |
| `RULES.md`      | Hard limits that hold whatever the analysis suggests                                                                                                                                                             |
| `MEMORY.md`     | What running it has taught us                                                                                                                                                                                    |
| `cases/*.json`  | Frozen past cases with the correct answers recorded                                                                                                                                                              |

The manifest is what a reviewer reads. Its `departments` must match `WORKFLOW_DEPARTMENTS` in `apps/web/lib/access-model.ts`, and a test enforces that. The manifest's TypeScript shape is `WorkflowManifest` in `packages/workflows/src/types.ts`.

The repo ships one example package, `invoice-check` (page `/admin/invoice-check`, department `accounting`). It checks that an invoice's printed total equals the sum of its line items. The same evaluator (`packages/workflows/src/invoice-check.ts`) backs the page and the frozen cases, so what a person sees and what the release gate checks can't drift apart. Copy that folder to start your own.

## Adding a workflow

1. Copy `packages/workflows/definitions/invoice-check/` to `definitions/<your-key>/` and edit the manifest, SOP, rules and memory.
2. Write the evaluator in `packages/workflows/src/<your-key>.ts` and register the package (manifest, cases, evaluator) in `WORKFLOW_PACKAGES` in `packages/workflows/src/index.ts`.
3. Add the page under `apps/web/app/admin/<your-key>/` and add its surface and departments to `WORKFLOW_DEPARTMENTS` in `apps/web/lib/access-model.ts`. Departments are `user_types` keys; the shipped ones are listed in `DEPARTMENT` in the same file.
4. Open a PR. The release gate runs on it.

## The release gate

`packages/workflows/src/release-gate.test.ts` runs in CI on every PR and on `main` before the deploy job, so nothing ships past it. It fails when:

- any frozen case gives a different answer. Figures are compared exactly, and the failure names the key that differed;
- a package is at stage **`production`** with fewer than **5 production cases**. Synthetic cases don't count;
- a package **reads outside content and writes to a system of record**;
- the manifest is malformed, a case has no expected answer, two cases share a name, or a case file on disk isn't registered in `src/index.ts`.

## Stages and going live

`development` → `validation` → `production`.

- **`manifest.stage`** in git says what a package is **ready** for. Raising it is a PR, and the release gate checks it: `production` needs at least 5 production cases.
- **A signed-off release** makes it **live** at that stage (`workflow_releases`). A builder requests one over the [builder MCP](builder-mcp.md) with `workflow_promote`. The request is refused unless the deployed package is ready for that stage and every case passes right now. It lands in `/admin/approvals`, where someone **other than the builder** signs it off. That can be a founder, an admin, or the workflow's process owner (the validator). Approval puts it live immediately. See [approvals-held-state.md](approvals-held-state.md).

Who sees a packaged workflow:

| Live stage                | Who sees it                                                         |
| ------------------------- | ------------------------------------------------------------------- |
| none (not yet signed off) | founders, admins, builders                                          |
| `validation`              | the above, plus the manifest's `processOwner` (the named validator) |
| `production`              | the above, plus every member of the workflow's departments          |

`workflow_demote` revokes the newest release at once, for example when a live workflow is reported giving wrong answers. Taking access away needs no second signature. A workflow surface listed in `WORKFLOW_DEPARTMENTS` without a package keeps plain department access.

## Feedback and the review queue

Every workflow page has a feedback box: thumbs up or down, a comment, and **"this is a suggestion"**, which is allowed on a good result too. The person only says what they noticed. The workflow, version, run, page, and their role and department are attached automatically.

Everything lands in **one queue**, `/admin/workflow-feedback`, and nothing changes a workflow on its own.

- **Who sees it:** founders, admins and builders see every workflow's feedback. A workflow's initiative owner sees theirs.
- **Who decides:** the **initiative owner**, or a founder or admin, records what each submission becomes. The options are a rule change, a memory entry, an SOP revision, a new test case, a code fix, or nothing. The change itself is then a PR. A wrong answer that becomes a test case follows the steps under "Adding a real case" below.
- **Patterns first:** the queue opens with per-workflow counts, because many ratings that point the same way say more than one strong complaint.

Builders can read the queue over MCP with `feedback_list`.

## Adding a real case

Every wrong answer reported in production should become a new case before the fix ships. Cases are added by hand:

1. Write the case as JSON, in the same shape as `definitions/invoice-check/cases/synthetic-02-overbilled.json`: `name`, `source` (`production` for real cases, `synthetic` otherwise), `recordedAt`, `recordedBy`, `note`, the `input` the workflow received, and the `expected` answer.
2. **Check the expected answer with the process owner.** The case should record the correct answer, not what the current code gives. If the code is wrong, the case fails until the code is fixed, which is the point.
3. Save it as `packages/workflows/definitions/<key>/cases/<name>.json`, import it and add it to that package's `cases` list in `packages/workflows/src/index.ts`, and open a PR.

`workflow_tests_run` runs a package's cases against the code deployed on the server.
