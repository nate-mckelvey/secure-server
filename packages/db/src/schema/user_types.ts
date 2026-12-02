/**
 * packages/db/src/schema/user_types.ts
 *
 * Admin-manageable user types (e.g. Admin, Accounting, Operations) — the
 * business-role dimension on portal users. DELIBERATELY a table, not an
 * enum: founders create new types at runtime via /admin/user-types, no
 * migration needed.
 *
 * Orthogonal to `users.role`: `role='founder'` remains the /admin access
 * gate (unchanged); the user TYPE drives which DevJock orchestrator the
 * user's /chat talks to. Each type carries its own `devjock_agent_id` —
 * that agent's prompt stack + attached tool set is what limits what the
 * type can see and do (the DJAF access model). NULL agent id = the type
 * falls back to the portal-default orchestrator
 * (DEVJOCK_ORCHESTRATOR_AGENT_ID).
 *
 * Provisioning: scripts/devjock/provision-orchestrator.mjs --type <key>
 * stamps out `<client>-<key>-orchestrator` to full DJAF canon and prints
 * the agent id to paste into the type's admin form.
 */

import { mysqlTable, bigint, varchar, boolean, datetime, int } from 'drizzle-orm/mysql-core';
import { sql } from 'drizzle-orm';

/**
 * @TenantScoped platform
 *
 * Portal-wide type registry (single-tenant portal) — same rows apply to
 * every user; no tenant filter required.
 */
export const userTypes = mysqlTable('user_types', {
  id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

  // Stable machine key (lowercase slug), e.g. 'accounting'. Used by the
  // provisioning script for agent naming and by the invocation ledger.
  // UNIQUE — renames change the label, never the key.
  typeKey: varchar('type_key', { length: 64 }).notNull().unique(),

  // Operator-facing display name, e.g. 'Accounting'.
  label: varchar('label', { length: 100 }).notNull(),

  // Optional operator-facing description of the type's scope/purpose.
  description: varchar('description', { length: 500 }),

  // The DevJock agent this type's /chat routes to. NULL = portal default.
  // Agent ids are DevJock-side integers (provisioned per workspace).
  devjockAgentId: int('devjock_agent_id', { unsigned: true }),

  // Inactive types keep their users + history but route to the portal
  // default orchestrator and can't be assigned to new users.
  active: boolean('active').notNull().default(true),

  createdAt: datetime('created_at', { mode: 'date', fsp: 3 })
    .notNull()
    .default(sql`(CURRENT_TIMESTAMP(3))`),
  updatedAt: datetime('updated_at', { mode: 'date', fsp: 3 })
    .notNull()
    .default(sql`(CURRENT_TIMESTAMP(3))`),
});

export type UserType = typeof userTypes.$inferSelect;
export type NewUserType = typeof userTypes.$inferInsert;
