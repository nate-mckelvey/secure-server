# Orchestration patterns

There is no workflow engine. Every piece of automated work in the portal is
one of three shapes, chosen by how long it runs and what starts it. This keeps
each job's code readable top to bottom, testable with plain unit tests, and
visible in one admin page per shape.

## The three patterns

### A. Cron-triggered — `client-scheduler`

Time-based work. The schedule is `SCHEDULED_CRON_JOBS` in
`packages/shared/src/scheduled-cron-jobs.ts` and the handlers live in
`packages/scheduler-jobs/src/handlers/`.

| Cron                        | When (ET)     | What                                                              |
| --------------------------- | ------------- | ----------------------------------------------------------------- |
| `cleanup-tokens`            | daily 02:30   | Enqueue the token-hygiene sweep (runs on the worker)              |
| `daily-audit-log-redaction` | daily 04:00   | Redact PII in audit rows older than 30 days                       |
| `daily-health-rollup`       | daily 06:15   | Email founders yesterday's AI cost digest (anomaly-flagged)       |
| `config-drift-check`        | Mondays 08:00 | Compare live DevJock agents with the pins in `client.config.json` |

Rules: every handler is idempotent (PM2 restarts can double-fire), handles
its own errors, and logs start, end and duration. Anything longer than ~30
seconds enqueues a queue job instead of running inline. A database lock
keeps a cron from overlapping itself. `/admin/scheduler-crons` shows the
schedule, the last run, any override, and a "trigger now" button gated by
blast radius.

### B. Queued job — `client-worker`

Work that is long, retry-worthy, or started by a person but finished in the
background. Producers enqueue onto one of the BullMQ queues in
`packages/shared/src/queue.ts`; `apps/worker/index.ts` consumes them.

| Queue            | Started by                           |
| ---------------- | ------------------------------------ |
| `gdpr-erasure`   | an admin erasing a soft-deleted user |
| `cleanup-tokens` | the `cleanup-tokens` cron            |

Every job carries an idempotency key, retries up to 3 times with backoff, and on final
failure its dead-letter handler writes an `orchestrator.<queue>.dead_letter`
audit row and alerts. `/admin/queues` shows live depth, failed jobs (retry,
pause, clear) and the dead-letter history. Without `REDIS_URL` nothing is
consumed — see [runbooks/redis-url-provisioning.md](runbooks/redis-url-provisioning.md).

### C. Direct code in the request

Short, deterministic work that runs inside a Server Action or route handler:
the `invoice-check` example workflow and every admin action. Packaged
workflows are tested against frozen cases before release
([workflow-packages.md](workflow-packages.md)).

## Where AI fits

AI agents are a step inside these patterns, never a pattern of their own.
Chat (C) calls the orchestrator agent; a queued job (B) that needs an agent
calls it the same way. Every
call goes through `ledgeredAgentCall()`: spend ceiling, ledger row, and a
"dormant" result while `AI_PROVIDER` is off. See
[devjock-orchestrator.md](devjock-orchestrator.md).

## Choosing a pattern

1. Does it run on a clock? → **A** (enqueue onto **B** if it takes more than ~30s).
2. Can it take longer than a request, need retries, or fan out? → **B**.
3. Otherwise → **C**.

## What we don't do

- No workflow engine or DAG runner, and no database triggers — the
  behaviour lives in TypeScript where it is typed, tested and reviewed.
- No job that sends email or messages on its own: anything an agent wants
  to change is held for a person, and two-person approval guards promotions
  ([approvals-held-state.md](approvals-held-state.md)).
