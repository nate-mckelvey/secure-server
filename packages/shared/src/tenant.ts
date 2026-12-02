/**
 * packages/shared/src/tenant.ts
 *
 * Tenant-context middleware. Carries a runtime tenant binding via
 * AsyncLocalStorage so downstream code can read the current tenant_id +
 * scope without threading it through every function signature.
 *
 * Shipped at P1-50a session 3 (S25). Phase 1 gate criterion 5
 * ("`tenantScopedQuery` and `adminScopedQuery` middleware tested") was a
 * P1-50a deliverable that S1+S2 deferred; this is the deferred half.
 *
 * Today's role (S25):
 *   - Cross-tenant test harness uses `tenantScopedQuery({...}, fn)` to
 *     establish a runtime tenant context, then verifies that queries
 *     under that context (which still carry explicit WHERE clauses)
 *     only return rows belonging to the bound tenant. Cross-tenant
 *     attempts (queries that target another tenant's row identifiers)
 *     must return 0 rows even if the binding says otherwise — the
 *     binding is informational, not authoritative.
 *
 * Future role (Phase 1.5+):
 *   - A Drizzle middleware will read `getTenantContext()` and
 *     auto-append `WHERE tenant_id = ctx.tenant_id` to every query
 *     against a scoped table. The eslint require-tenant-scope rule
 *     can then bypass on `isInsideTenantScopedQuery()` (parallel to
 *     the existing `isInsideAdminScopedQuery()` recognition). NEITHER
 *     piece is shipped in S25 — auto-injection is out of scope for
 *     this session; today the wrap is a context carrier only.
 *
 * Why three scope kinds (`client`, `prospect`, `tenant-root`):
 *   The data model has three "tenant root" shapes. A `client` scope
 *   binding fixes `tenant_id = clients.id` for queries against
 *   client-scoped tables. A `prospect` scope binding fixes
 *   `tenant_id = prospect_sessions.id` for queries against
 *   prospect-scoped tables. A `tenant-root` scope binding fixes
 *   `id = ctx.tenant_id` for queries against the tenant root itself
 *   (today: just `clients`; future: any table where the row IS the
 *   tenant). The scope kind matches the eslint rule's classification
 *   so future Drizzle middleware can inject the right column.
 *
 * Audit logging:
 *   `tenantScopedQuery` does NOT write to admin_audit_log. That table
 *   is reserved for cross-tenant administrative bypass via
 *   `adminScopedQuery`. A tenant-bound query is the default,
 *   non-privileged path — auditing every one would be noise.
 *
 * Nesting:
 *   Nesting `tenantScopedQuery` inside another `tenantScopedQuery`
 *   establishes a new context for the inner scope. The previous
 *   context is restored when the inner callback returns. Mixing
 *   tenants in a single transaction is a code smell — surface it via
 *   review, not a runtime check.
 *
 *   Nesting inside `adminScopedQuery` is allowed: the admin wrap
 *   audits, then the inner tenant wrap binds runtime context for
 *   helpers below it (e.g., a per-tenant migration script that runs
 *   under admin authority).
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export type TenantScopeKind = 'client' | 'prospect' | 'tenant-root';

export interface TenantContext {
  /**
   * The tenant identifier under which queries inside the wrap should
   * implicitly run. For `client` and `tenant-root` scope this is a
   * `clients.id`; for `prospect` scope this is a `prospect_sessions.id`.
   * Both are non-negative integers; 0 is reserved as the pre-trigger
   * sentinel (see prospect-funnel-writes.ts) and is NOT a valid tenant
   * binding.
   */
  tenant_id: number;
  /**
   * Which dimension of tenancy this binding addresses. `client` is the
   * common path post-conversion; `prospect` covers the pre-conversion
   * funnel; `tenant-root` covers queries against the tenant root table
   * itself (e.g. fetching a clients row by id from inside a tenant
   * context).
   */
  scope: TenantScopeKind;
}

const tenantStorage = new AsyncLocalStorage<TenantContext>();

/**
 * Read the current tenant binding, or undefined if not inside a
 * `tenantScopedQuery` wrap.
 *
 * Used by future Drizzle middleware (Phase 1.5+) to inject WHERE
 * clauses; today consumed by the cross-tenant test harness for
 * assertion bookkeeping.
 */
export function getTenantContext(): TenantContext | undefined {
  return tenantStorage.getStore();
}

/**
 * True when the calling code is lexically (well, asynchronously)
 * inside a `tenantScopedQuery` callback. Parallel to
 * `isInsideAdminScopedQuery` in the eslint rule's AST helpers, but
 * runtime — the eslint helper inspects AST, this inspects the live
 * AsyncLocalStorage frame.
 */
export function isInsideTenantScopedQuery(): boolean {
  return tenantStorage.getStore() !== undefined;
}

/**
 * Run `query` with `ctx` as the active tenant binding. Mirrors the
 * shape of `adminScopedQuery` for consistency. Returns whatever
 * `query` returns; rethrows on failure.
 *
 * Validates `ctx.tenant_id > 0` to avoid binding to the pre-trigger
 * sentinel by accident — that would silently produce queries that
 * filter by `tenant_id = 0`, returning empty result sets that look
 * legitimate.
 *
 * @example
 *   const rows = await tenantScopedQuery(
 *     { tenant_id: prospectSession.id, scope: 'prospect' },
 *     () => loadProspectFunnelState(prospectSession.id),
 *   );
 */
export async function tenantScopedQuery<T>(
  ctx: TenantContext,
  query: () => Promise<T>
): Promise<T> {
  if (!Number.isInteger(ctx.tenant_id) || ctx.tenant_id <= 0) {
    throw new Error(
      `tenantScopedQuery: ctx.tenant_id must be a positive integer (got ${String(ctx.tenant_id)}). ` +
        `0 is the pre-trigger INSERT sentinel and is not a valid tenant binding. ` +
        `Use adminScopedQuery for cross-tenant or pre-tenant work.`
    );
  }
  if (ctx.scope !== 'client' && ctx.scope !== 'prospect' && ctx.scope !== 'tenant-root') {
    throw new Error(
      `tenantScopedQuery: ctx.scope must be 'client' | 'prospect' | 'tenant-root' (got '${String(
        ctx.scope
      )}').`
    );
  }
  return tenantStorage.run({ tenant_id: ctx.tenant_id, scope: ctx.scope }, query);
}
