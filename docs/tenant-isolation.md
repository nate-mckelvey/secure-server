# Tenant isolation

Secure Server serves one company, but the schema keeps a tenant model and the
isolation controls stay on. They cost little, they catch a class of bugs
(queries that forget whose data they read), and they keep the door open to
hosting more than one tenant later.

## Why app-layer isolation

The portal runs on MySQL 8, which has no row-level security. Isolation is
enforced in the application layer with **three reinforcing controls**:

1. **`@TenantScoped` JSDoc annotations** on every Drizzle table declaration.
2. **`packages/db/scoped-tables.json`**, generated from those annotations and
   committed to the repo. CI fails if it's out of sync.
3. **The `bobos/require-tenant-scope` ESLint rule**, which reads
   `scoped-tables.json` and fails any query against a scoped table that
   doesn't include the appropriate scoping filter (or isn't wrapped in
   `adminScopedQuery`).

Defense in depth — all three must break for a leak. The rules live in
[`packages/eslint-plugin-bobos`](../packages/eslint-plugin-bobos/README.md).

## The seven scope kinds

```typescript
// packages/db/build-scoped-tables.ts
type ScopeKind =
  | 'client' // FK-keyed: filter by <var>.clientId
  | 'prospect' // pre-conversion data: filter by <var>.id or <var>.prospectSessionId
  | 'platform' // global; NO tenant filter (positive listing)
  | 'user' // user-keyed: filter by id / userId / ownerUserId / ...
  | 'inherited' // FK derives tenant from a parent table; require innerJoin/leftJoin
  | 'admin-context' // require adminScopedQuery wrap
  | 'tenant-root'; // the row IS the tenant: filter by <var>.id
```

The tables shipped today and their scopes are listed in
`packages/db/scoped-tables.json`.

### `client`

Business tables holding a tenant's data. Today: `client_connections` (the
integration-credential vault). Canonical filter: `<var>.clientId`. The rule
also accepts a polymorphic `(targetType, targetId)` pair, but only both
columns together — see [Polymorphic targets](#polymorphic-targets).

### `prospect`

Supported by the tooling for pre-signup data keyed by a prospect session
(`<var>.id` for the parent row, `<var>.prospectSessionId` for child rows). No
shipped table uses it.

### `platform`

Tables intentionally global: `user_types`, `verification_tokens`,
`agent_web_fetches`, `scheduled_cron_overrides`, `workflow_releases`,
`workflow_feedback`. Listed positively in `scoped-tables.json` so the lint
rule knows NOT to require a tenant filter.

### `user`

Tables keyed by user: `users`, `accounts`, `user_sessions`, `chat_sessions`,
`user_credentials`, `builder_mcp_keys`, `account_security_tokens`,
`user_trusted_devices` and the `user_2fa_*` tables. The rule accepts ANY of
the row-owner columns: `id`, `userId`, `ownerUserId`, `actorUserId`,
`proposerUserId`, `approverUserId`, `sessionToken`, `agentSlug`. Broader than
`tenant-root` on purpose: a row's "owner" is fluid (an actor on a session, a
proposer on a pending action, a session-token-keyed lookup, etc.).

### `inherited`

A child table whose tenant derives from a parent. Today: `chat_messages`
and `agent_invocations` both inherit from `chat_sessions`. The annotation
declares `parent=<table_name>`; the lint rule requires an `innerJoin` /
`leftJoin` to that parent variable so the parent's filter can apply.

### `admin-context`

Internal admin tables that should never appear in member-facing responses:
`audit_log`, `pending_actions`, `security_events`. Reading them requires
`adminScopedQuery({ reason, tenant_id? }, fn)`, which writes a structured
log entry.

INSERTs are EXEMPT — they extend the ledger rather than bypassing isolation,
and the DB-level NOT NULL constraints catch missing keys.

### `tenant-root`

The row IS the tenant. Today: only `clients`. Canonical filter: `<var>.id`,
because `clients.id` IS the `tenant_id` value carried by every downstream
client-scoped row. Reusable for any future table where this contract holds.

## Annotation form

```typescript
// packages/db/src/schema/clients.ts

/**
 * @TenantScoped tenant-root
 *
 * The clients table is the tenant root. Every row's own `id` IS the
 * `tenant_id` value carried by every downstream client-scoped row.
 */
export const clients = mysqlTable('clients', { ... });

/**
 * @TenantScoped inherited parent=chat_sessions
 *
 * agent_invocations inherits tenancy from its parent chat_session.
 */
export const agentInvocations = mysqlTable('agent_invocations', { ... });

/**
 * @TenantScoped platform
 *
 * Department definitions. Same rows visible to everyone.
 */
export const userTypes = mysqlTable('user_types', { ... });

/**
 * @TenantScoped client
 *
 * client_connections uses the `clientId` FK column for tenant scoping.
 */
export const clientConnections = mysqlTable('client_connections', { ... });
```

The generated `scoped-tables.json` is the single source of truth for the
ESLint rule and the CI sync gate. Regenerate after every annotation change:

```
pnpm db:scoped-tables                                   # writes JSON
pnpm db:scoped-tables --check   # CI gate
```

## Two query primitives

### `tenantScopedQuery({ tenant_id, scope }, fn)`

Source: `packages/shared/src/tenant.ts`. An AsyncLocalStorage context
carrier.

```typescript
import { tenantScopedQuery } from '@client/shared';

const rows = await tenantScopedQuery({ tenant_id: clientId, scope: 'client' }, () =>
  loadConnections(clientId)
);
```

- `scope` is one of `'client' | 'prospect' | 'tenant-root'`.
- Validates `tenant_id > 0`; passing `0` throws synchronously.
- Validates `scope` membership; passing an unknown scope throws.
- **What it does today:** binds runtime context for any code that wants to
  read `getTenantContext()`. Manual WHERE clauses are STILL required — the
  wrap does NOT auto-inject filters and the ESLint rule does NOT bypass on
  it. A Drizzle middleware that auto-injects the filter from this context is
  a possible future addition.

Nesting: `tenantScopedQuery` inside another `tenantScopedQuery` establishes a
new binding for the inner callback; the outer is restored on return. Mixing
tenants in a single transaction is a code smell — surface it in review, not
a runtime check. Nesting INSIDE `adminScopedQuery` is allowed (the admin wrap
audits; the inner tenant wrap binds runtime context for helpers).

### `adminScopedQuery({ reason, tenant_id? }, fn)`

Source: `packages/shared/src/admin.ts` (the web app's audited variant is in
`apps/web/lib/audit-log.ts`). An audited bypass.

```typescript
import { adminScopedQuery } from '@client/shared';

const recent = await adminScopedQuery({ reason: 'monthly_security_review' }, () =>
  db.select().from(securityEvents).limit(100)
);
```

- `reason` is required and must be ≥ 4 chars. It is logged, so it should
  make sense to someone reviewing admin access later.
- `tenant_id` is optional but recommended for single-tenant admin work.
- Logs `admin.scoped_query.start` / `.ok` / `.error` via the structured
  logger.
- Use sparingly. The default path is scoped queries; the admin bypass is for
  reports, security audits, support lookups and maintenance scripts.

A single-string form is also supported: `adminScopedQuery('reason', fn)`.
The ESLint rule recognizes BOTH shapes; new code should use the object form
so `tenant_id` can ride along.

## Query patterns

### Standard client-scoped query (FK-keyed)

```typescript
import { db, clientConnections, eq } from '@client/db';

const rows = await db
  .select()
  .from(clientConnections)
  .where(eq(clientConnections.clientId, clientId));
// ESLint: bobos/require-tenant-scope ✓
```

### Tenant-root (`clients.id` IS the tenant)

```typescript
const client = await db.select().from(clients).where(eq(clients.id, clientId));
// ESLint: bobos/require-tenant-scope ✓
```

### User-scoped

```typescript
const session = await db.select().from(userSessions).where(eq(userSessions.sessionToken, token));
// ESLint: bobos/require-tenant-scope ✓ (sessionToken is in USER_KEYED_PROPS)
```

### Inherited (must JOIN to declared parent)

```typescript
const messages = await db
  .select()
  .from(chatMessages)
  .innerJoin(chatSessions, eq(chatMessages.chatSessionId, chatSessions.id))
  .where(eq(chatSessions.userId, userId));
// ESLint: bobos/require-tenant-scope ✓ (joined to parent chat_sessions)
```

### Platform (no filter required)

```typescript
const departments = await db.select().from(userTypes);
// ESLint: ✓ (positive listing in scoped-tables.json)
```

### Admin-context (audited bypass)

```typescript
import { adminScopedQuery } from '@client/shared';

const recentSecurityEvents = await adminScopedQuery({ reason: 'monthly_security_review' }, () =>
  db.select().from(securityEvents).limit(100)
);
// ESLint: ✓ (admin-context table wrapped in adminScopedQuery)
```

## Polymorphic targets

A `client`-scoped table may address rows with a polymorphic
`(target_type, target_id)` pair instead of a `client_id` column. Filtering
by `target_id` alone would collide rows across target spaces (`target_id=1`
for one target type is a different row from `target_id=1` for another), so
the rule reports `missingClientPolymorphicFilter` whenever it sees ONE column
of the pair, and `missingClientFilter` if neither (nor `clientId`) is
present. No shipped table uses this shape today.

## What the ESLint rule actually checks

For any `db.select()…from(<var>)`, `db.update(<var>)`, or `db.delete(<var>)`:

1. Look up `<var>` in `scoped-tables.json`. If not found, no requirement.
2. If `scope === 'platform'`, no requirement.
3. If the call is lexically inside an `adminScopedQuery(reason, fn)`
   callback, no requirement (audited bypass).
4. Otherwise, dispatch on scope:
   - **`client`** — require a `<var>.clientId` reference in a `.where()` /
     `.innerJoin()` / `.leftJoin()` argument tree, OR the polymorphic pair
     (`<var>.targetType` AND `<var>.targetId` together).
   - **`tenant-root`** — require a `<var>.id` reference.
   - **`prospect`** — require `<var>.id` OR `<var>.prospectSessionId`.
   - **`user`** — require ANY of `id`, `userId`, `ownerUserId`, `actorUserId`,
     `proposerUserId`, `approverUserId`, `sessionToken`, `agentSlug`.
   - **`inherited`** — require an `innerJoin` / `leftJoin` whose first
     positional argument is the declared parent variable name.
   - **`admin-context`** — must be wrapped in `adminScopedQuery` (already
     handled by step 3).

`db.insert(<var>)` is exempt: INSERTs ADD a tenant-keyed row rather than
bypassing isolation, and the DB-level NOT NULL constraints catch missing
keys at runtime.

When uncertain, the rule errs on the side of failing — adding a tenant filter
to a false positive is cheap; missing one in production is not.

### File-pattern exemptions (eslint.config.mjs)

A few tightly-scoped blocks turn the rules off. Each has an inline
justification comment.

| Pattern                                                                                                 | Why                                                                                                            |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `**/*.test.ts`, `**/*.test.tsx`, `**/test/**`, `**/tests/**`                                            | Test code uses synthetic data; `require-tenant-scope` off.                                                     |
| `**/*.integration.test.ts` and the `test-utils/` folders                                                | Integration tests and fixture helpers exercise raw SQL; `no-raw-query` also off.                               |
| `packages/db/drizzle/**`, `packages/db/seed/**`                                                         | Drizzle-generated migrations + seed modules.                                                                   |
| `packages/db/seed.ts`, `packages/db/migrate.ts`, `packages/db/reset.ts`, `packages/db/e2e-provision.ts` | DB infra scripts running as the deploy operator, not as a tenant.                                              |
| `apps/web/lib/audit-log.ts`, `apps/web/lib/security-alerts.ts`                                          | Canonical writers for `audit_log` / `security_events` — wrapping them in `adminScopedQuery` would be circular. |

No blanket sweeps, and no `eslint-disable` lines for the tenant-scope rules
in production code. If you ever need one, it must carry a justification —
see the plugin README.

## How to add a new scope kind

Updating `ScopeKind` requires three places to change in lockstep. If any one
diverges, CI catches it via the `--check` gate or the `scoped-tables-in-sync`
rule.

1. **`packages/db/build-scoped-tables.ts`** — add the variant to the
   `ScopeKind` union and to the `ANNOTATION_RE` regex. Update the doc
   comment with the new kind's contract.
2. **`packages/eslint-plugin-bobos/rules/require-tenant-scope.js`** — add a
   new `<KIND>_KEYED_PROPS` constant if the rule should accept a specific
   set of filter columns; add a new `messages.<missingFooFilter>` entry; add
   a new branch in `reportFor()` that fires when no acceptable filter is
   present.
3. **`packages/eslint-plugin-bobos/rules/scoped-tables-in-sync.js`** — update
   the parallel `ANNOTATION_RE` regex so the two rules stay synchronized.

Then regenerate: `pnpm db:scoped-tables`.

## Related docs

- [architecture.md](architecture.md) — top-level architecture
- [security-baseline.md](security-baseline.md) — security baseline
- [dev-workflow.md](dev-workflow.md) — developer workflow
