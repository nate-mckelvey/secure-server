/**
 * packages/db/src/schema/clients.ts
 *
 * Long-term tenant root for converted prospects. Drafted at P1-50a session 2;
 * lands in 0004_p1_50a_session_2_clients_and_polymorphic.sql.
 *
 * Tenant model (per data-model-reference §0001_tenant_baseline):
 *   `clients` IS the tenant root — it has no parent. Other tables that are
 *   `[CS]` client-scoped FK or polymorphically reference `clients.id` as
 *   their `tenant_id`.
 *
 *   @TenantScoped annotation: `tenant-root` (flipped from `admin-context`
 *   at P1-50a session 3 / S25). The new `tenant-root` scope kind was added
 *   in lockstep — see `packages/db/build-scoped-tables.ts` for the type
 *   union + regex update and `packages/eslint-plugin-bobos/rules/
 *   require-tenant-scope.js` for the `tenant-root` handler. Recognized
 *   filter: `<var>.id` (the row IS the tenant, so `id` IS the tenant
 *   identifier from any downstream perspective). Distinct from `client`
 *   scope (which filters via FK column `<var>.clientId`) and `user` scope
 *   (which accepts a broader row-owner key set). Direct-filter call sites
 *   that filter by anything other than `<var>.id` must wrap in
 *   `adminScopedQuery()` and explain the bypass.
 *
 * Skeleton scope:
 *   The columns below are the minimum-viable set to (a) act as a valid FK
 *   target for `prospect_sessions.converted_to_client_id` and (b) carry
 *   enough identity for support workflows. The previous project's digest
 *   and Stripe columns were removed in migration 0011.
 *
 *   Extension contract: any column added later MUST be either nullable or
 *   carry a sensible DEFAULT, since existing rows will pre-date the column.
 */

import { mysqlTable, bigint, varchar, mysqlEnum, datetime, index } from 'drizzle-orm/mysql-core';

// S257 PE-4 — 'migrated_legacy': bulk-migrated legacy accounts (scope v2
// D1v2). DISTINCT from 'active' so every active-fleet automation (weekly
// digest, testimonial/case-study sweeps, re-engagement, admin-helper
// rosters, CE/TA surfaces, connection metrics) excludes them by its
// existing status='active' positive filter — pinned by write-safety
// invariant (28). Promotion to 'active' is a deliberate founder action.
export const clientStatus = ['active', 'suspended', 'closed', 'migrated_legacy'] as const;
export type ClientStatus = (typeof clientStatus)[number];

/**
 * @TenantScoped tenant-root
 */
export const clients = mysqlTable(
  'clients',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    name: varchar('name', { length: 200 }).notNull(),

    // Primary point of contact for support / billing comms. Nullable: a
    // freshly-converted prospect may not have a verified contact email
    // yet (the prospect_session captured contact_email separately on
    // first touch; conversion-time logic decides which one wins).
    primaryContactEmail: varchar('primary_contact_email', { length: 255 }),
    primaryContactName: varchar('primary_contact_name', { length: 200 }),

    // Lifecycle state. Soft-suspend / soft-close pattern; hard delete is a
    // two-person admin op (§23.6). The eslint require-tenant-scope rule's
    // `client` scope handler will gate read access by tenant once Phase
    // 1.5+ wires auth-bound queries.
    status: mysqlEnum('status', clientStatus).notNull().default('active'),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
    updatedAt: datetime('updated_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
  },
  (t) => ({
    statusIdx: index('clients_status_idx').on(t.status),
    primaryContactEmailIdx: index('clients_primary_contact_email_idx').on(t.primaryContactEmail),
  })
);

export type Client = typeof clients.$inferSelect;
export type NewClient = typeof clients.$inferInsert;
