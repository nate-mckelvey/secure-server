# Operational runbook — audit-log PII redaction

**Cron:** `daily-audit-log-redaction` at 04:00 America/New_York daily, run by the `client-scheduler` PM2 process.
**Blast radius:** `low` (database only — a per-row `UPDATE` on `audit_log` setting `redacted_at` plus a redacted `payload_json` / `audit_reason`; no user-facing effect).
**Surface:** `/admin/audit-log` (read-only observability; founder-only). Manual retrigger via the "Trigger now" button on `/admin/scheduler-crons`.
**Registry:** `packages/shared/src/audit-log-redaction-rules.ts`.

## 1. What it does

The `audit_log` table accumulates rows from every cron tick, every admin Server Action, every `adminScopedQuery` bypass and every auth event. The schema contract (`packages/db/src/schema/audit_log.ts`) is that PII is scrubbed from rows older than 30 days. This cron enforces it.

Per-tick steps:

1. Compute `cutoff = NOW - 30 days`. Rows with `created_at < cutoff AND redacted_at IS NULL` are eligible.
2. `SELECT id, action_type, payload_json, audit_reason FROM audit_log WHERE <eligibility> ORDER BY id ASC LIMIT 500`.
3. For each row:
   - Look up the redaction rule via `findRedactionRule(action_type)`.
   - **Rule missing:** increment `rulesMissingCount`, skip the row, and (once per unique missing prefix) write a `cron.daily_audit_log_redaction.rule_missing` audit row. The row stays unredacted; the next tick after a registry update picks it up.
   - **Rule present:** apply `redactPayloadJson` + `redactAuditReason` and `UPDATE audit_log SET payload_json=?, audit_reason=?, redacted_at=NOW WHERE id=? AND redacted_at IS NULL`. The `IS NULL` guard makes the update race-safe against a concurrent manual trigger and idempotent on re-runs.
4. Write ONE `cron.daily_audit_log_redaction.completed` audit row with `{rowsScanned, rowsRedacted, rowsWithMutation, rulesMissingCount, uniqueMissingPrefixes, durationMs, batchLimit, cutoffIso}`.
5. **Soft-fail semantics:** a database error mid-tick writes a `cron.daily_audit_log_redaction.failed` audit row and returns. The next tick carries on where the previous one stopped.

## 2. The redaction-rules registry

The registry lives in `packages/shared/src/audit-log-redaction-rules.ts`. Each rule has:

| Field                | Meaning                                                                                                                                                  |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prefix`             | `action_type` prefix the rule applies to. Exact-prefix-up-to-dot match; longest prefix wins.                                                             |
| `piiKeysInPayload`   | Keys in `payload_json` whose values get replaced with `<redacted:KEY>`. Sentinel `'*'` redacts the whole payload to `{redacted: true, originalKeys: N}`. |
| `replaceAuditReason` | When `true`, `audit_reason` is replaced with `<redacted: PII removed at 30-day window>`. Admin Server Actions normally need this.                        |
| `rationale`          | One-line explanation of the rule.                                                                                                                        |

## 3. Adding a new action_type

When new code introduces a NEW `action_type` prefix:

1. Decide whether `payload_json` carries PII. If yes, list the keys. If the shape is unstructured (unbounded JSON fragments), use the sentinel `'*'`.
2. Decide whether `audit_reason` carries PII. Admin Server Actions often embed the acting user's email → `replaceAuditReason: true`. System writers (cron, orchestrator, auth events) usually don't → `false`.
3. Add the rule to `AUDIT_LOG_REDACTION_RULES` in `packages/shared/src/audit-log-redaction-rules.ts`, placed **longest-prefix-first** so the linear scan picks the most specific match.
4. Change the writer and the registry **in the same pull request**.

If a writer ships without a rule, the next tick writes a `cron.daily_audit_log_redaction.rule_missing` audit row and skips those rows (they accumulate unredacted until a rule is added). `/admin/audit-log` shows them in its "Backlog" KPI.

## 4. Manual retrigger

Open `/admin/scheduler-crons`, find the `daily-audit-log-redaction` row and click **Trigger now**. The blast radius is `low`, so there's no type-to-confirm — one click runs the handler. A Redis lock (shared with the scheduled tick) prevents a double run.

Verify afterwards:

1. `/admin/audit-log` → the KPI strip shows a non-zero "Redacted" count once the cron has run at least once (and rows older than 30 days exist).
2. `/admin/audit-log?redactedFilter=only_redacted` → rows show the **redacted** badge.
3. The `/admin/scheduler-crons` mini-feed for `daily-audit-log-redaction` includes the `.completed` audit row with the tick's summary.

## 5. Reading the completion audit row

```sql
SELECT payload_json, audit_reason, created_at
FROM audit_log
WHERE action_type = 'cron.daily_audit_log_redaction.completed'
ORDER BY id DESC LIMIT 5;
```

Example payload:

```json
{
  "rowsScanned": 53,
  "rowsRedacted": 51,
  "rowsWithMutation": 38,
  "rulesMissingCount": 2,
  "uniqueMissingPrefixes": 1,
  "durationMs": 412,
  "batchLimit": 500,
  "cutoffIso": "2026-01-01T00:00:00.000Z",
  "outcome": "ok",
  "errorMessage": ""
}
```

- `rowsScanned`: rows selected this tick (≤ `batchLimit`).
- `rowsRedacted`: rows the handler wrote a redacted state for.
- `rowsWithMutation`: the subset of `rowsRedacted` where the payload or reason actually changed. For action types with no PII fields and `replaceAuditReason: false`, the row gets `redacted_at` set but its content passes through unchanged.
- `rulesMissingCount` / `uniqueMissingPrefixes`: non-zero means new code shipped an `action_type` without a registry entry. Open the `rule_missing` rows to find the prefix(es).

## 6. Forensic-utility tradeoff

The 30-day window follows data-minimisation principles:

- Investigations of incidents in the last 30 days see the full payload and reason.
- For events older than 30 days the row structure is preserved (`action_type`, `actor_user_id`, `target_type`, `target_id`, `created_at` intact) with PII-bearing payload fields masked. The `<redacted:email>` marker tells you WHICH key carried an email without revealing it.
- The `<redacted: PII removed at 30-day window>` reason marker keeps "an admin took an action" while removing the email.

If an investigation needs identity beyond 30 days, the user record (`/admin/users/<userId>`) still carries it. Unredacted audit payloads cannot be recovered from `audit_log` after the window.

## 7. Footguns

- **New admin Server Action without a specific rule:** the catch-all `admin` prefix covers it with `replaceAuditReason: true` + `piiKeysInPayload: []`. If the action's `payload_json` carries PII fields, add a more specific rule above the `admin` catch-all.
- **Race with a manual retrigger:** the per-row `WHERE redacted_at IS NULL` guard prevents re-redaction, and the scheduled tick and the manual trigger share the same Redis lock.
- **Backfill on first enable:** if you import an existing database, the first ticks may have a large backlog. The 500-row bound keeps each tick short; the backlog clears over successive daily ticks (or trigger it manually a few times).

## 8. Reference

- Schema contract: `packages/db/src/schema/audit_log.ts`.
- Registry: `packages/shared/src/audit-log-redaction-rules.ts`.
- Handler: `packages/scheduler-jobs/src/handlers/daily-audit-log-redaction.ts`.
- Cron registry entry: `packages/shared/src/scheduled-cron-jobs.ts` → `daily-audit-log-redaction`.
- Admin surface: `apps/web/app/admin/audit-log/page.tsx`; loader `apps/web/lib/admin/load-audit-log-overview.ts`.
- Scheduler survival across reboots: [`pm2-startup-on-reboot.md`](./pm2-startup-on-reboot.md).
