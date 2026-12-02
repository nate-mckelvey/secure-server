# eslint-plugin-bobos

Custom ESLint rules for the Secure Server monorepo (the `bobos` prefix is the
publisher's name). Three rules — all reach into
[`packages/db/scoped-tables.json`](../db/scoped-tables.json) (regenerated
from `@TenantScoped` JSDoc annotations via `pnpm db:scoped-tables`) for
the canonical list of tables that need tenant-isolation enforcement.

| Rule                                 | What it catches                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `bobos/require-tenant-scope`         | Drizzle queries against scoped tables that don't include the required tenant filter (or aren't wrapped in `adminScopedQuery`). |
| `bobos/no-raw-query-on-scoped-table` | Raw SQL (`db.execute(sql\`…\`)`, `sql.raw('…')`, `pool.query('…')`, bare `` sql`…` ``) that names a non-platform scoped table. |
| `bobos/scoped-tables-in-sync`        | Schema files whose `@TenantScoped` annotation has drifted from `scoped-tables.json`.                                           |

All three are wired in [`eslint.config.mjs`](../../eslint.config.mjs) at
the workspace level and run on every `pnpm lint`.

## `require-tenant-scope` — what counts as filtered

For a query against a scoped table the rule walks the chain
(`.from(<var>)`, `.update(<var>)`, `.delete(<var>)`) and inspects the
arguments of every `.where(...)` / `.innerJoin(...)` / `.leftJoin(...)` /
`.rightJoin(...)` / `.fullJoin(...)` it finds.

| Scope (from `scoped-tables.json`) | Required filter                                                                                                       |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `client`                          | A `<var>.clientId` MemberExpression somewhere in the where/join argument trees (or both `targetType` and `targetId`). |
| `tenant-root`                     | A `<var>.id` reference.                                                                                               |
| `prospect`                        | `<var>.id` or `<var>.prospectSessionId`.                                                                              |
| `user`                            | Any of `id`, `userId`, `ownerUserId`, `actorUserId`, `proposerUserId`, `approverUserId`, `sessionToken`, `agentSlug`. |
| `inherited`                       | `.innerJoin(<parentVar>, …)` (or one of the other join kinds) where `<parentVar>` matches the declared parent.        |
| `admin-context`                   | The query call is lexically inside `adminScopedQuery(reason, fn)`'s callback.                                         |
| `platform`                        | None — platform tables are global reference data.                                                                     |

INSERTs are intentionally exempt: they ADD a tenant-keyed row rather than
bypassing isolation, and the DB-level NOT NULL constraints on tenant
columns catch missing keys at runtime.

The rule recognizes both flavors of `adminScopedQuery` shipping in this
repo today — the `apps/web/lib/audit-log.ts` flavor (string `reason`) and
the `packages/shared/src/admin.ts` flavor (`string | { reason, tenant_id? }`)
— by matching the function name only, not the import source.

## File-pattern exemptions

The following paths are exempt in `eslint.config.mjs`:

| Path pattern                                                            | Why                                                                                                             |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `packages/db/drizzle/**`                                                | Generated migration SQL.                                                                                        |
| `packages/db/seed/**`                                                   | Seed modules. They INSERT reference data; they're idempotent on every deploy.                                   |
| `packages/db/seed.ts`, `packages/db/migrate.ts`, `packages/db/reset.ts` | Deploy infra scripts. They run as the deploy operator, not as a tenant.                                         |
| `apps/web/lib/audit-log.ts`, `apps/web/lib/security-alerts.ts`          | Canonical writers for `audit_log` and `security_events`. Wrapping them in `adminScopedQuery` would be circular. |
| `**/*.test.{ts,tsx}`, `**/test/**`, `**/tests/**`                       | Test code uses synthetic data and doesn't need the rule.                                                        |

Per-line escape hatch:

```ts
// eslint-disable-next-line bobos/require-tenant-scope -- justification: …
const all = await db.select().from(chatSessions);
```

Use sparingly; pair with an explicit justification comment. The
`require-tenant-scope` enforcement is an isolation-correctness gate, not
a style preference — most "exceptions" should go through
`adminScopedQuery(reason, fn)` so the bypass is audited.

## Tests

```bash
pnpm --filter eslint-plugin-bobos test
```

Vitest + ESLint's `RuleTester`. Each rule has a single suite covering
valid and invalid example bodies for every scope kind.
