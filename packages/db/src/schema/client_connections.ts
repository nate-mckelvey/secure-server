/**
 * packages/db/src/schema/client_connections.ts
 *
 * S176 Path DA — Client Connections substrate (v2.5 epic, Phase 1).
 *
 * One row per (client_id, provider). Lets a CLIENT grant the portal read access
 * to THEIR third-party marketing/data platform (GA4 first; Meta / Google Ads
 * / LinkedIn / GTM follow in Path DC) so the team can evaluate campaigns +
 * feed daily briefs. DISTINCT from the S173/S174 Google Workspace DWD
 * substrate (which reads the operator's OWN inboxes/calendars) — this is per-client
 * OAuth to the client's OWN third-party account.
 *
 * Tenant model:
 *   client scope (see the annotation on the table below) — mirrors
 *   client_meetings (S154) / testimonials (S149) / case_studies (S150): a
 *   `tenant_id INT NOT NULL` column set app-side at INSERT inside the
 *   schema-adjacent helpers
 *   (packages/db/src/client-connections.ts), NOT a BEFORE INSERT trigger
 *   (those are reserved for the polymorphic prospect-scoped tables). The
 *   row's tenant_id mirrors the parent client.id (clients is the tenant-root).
 *
 * Encryption-at-rest:
 *   `encrypted_access_token` + `encrypted_refresh_token` hold the AES-256-GCM
 *   base64 blobs produced by @client/shared/encryption.encrypt (S98 substrate).
 *   The plaintext OAuth tokens are NEVER persisted, logged, or echoed. The
 *   `encryption_key_id` stamps which key encrypted the row (default 'default')
 *   so a future key rotation can re-encrypt without a schema change. Decrypt
 *   happens only inside the GA4 read adapter at pull time.
 *
 * Status state machine:
 *   - pending    — connection row created (e.g. by a future explicit "begin
 *                  connect" affordance) but the OAuth round-trip has not yet
 *                  completed. At S176 the callback upserts straight to
 *                  'connected'; 'pending' is the defensive initial value.
 *   - connected  — OAuth exchange succeeded; tokens stored; usable for reads.
 *   - paused     — S224 Path CO-C: the client was SUSPENDED (a temporary,
 *                  reversible deactivation). Reads pause but the encrypted
 *                  tokens are PRESERVED, so unsuspending the client restores
 *                  'connected' WITHOUT a client reconnect. Distinct from
 *                  'revoked' (which clears tokens) precisely so suspend is
 *                  reversible.
 *   - revoked    — the client (or founder) revoked access, OR the client was
 *                  CLOSED (terminal deactivation; S224 CO-C); tokens cleared
 *                  (least-privilege). Terminal — reactivating a closed client
 *                  does NOT restore tokens; the client must reconnect.
 *   - error      — last token refresh / read failed; error_message carries why.
 *
 * Core-metrics cache:
 *   `last_metrics_json` holds the most recent canonical "core metrics" pull
 *   (sessions / users / conversions / pageviews over a window) surfaced in
 *   /admin/client-connections. NOT yet wired into briefs or an agent (Q6).
 */

import {
  mysqlTable,
  bigint,
  varchar,
  mediumtext,
  json,
  mysqlEnum,
  datetime,
  int,
  index,
  unique,
} from 'drizzle-orm/mysql-core';

import { clients } from './clients';

export const clientConnectionStatus = [
  'pending',
  'connected',
  'revoked',
  'error',
  'paused',
] as const;
export type ClientConnectionStatus = (typeof clientConnectionStatus)[number];

/**
 * @TenantScoped client
 */
export const clientConnections = mysqlTable(
  'client_connections',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    tenantId: int('tenant_id').notNull(),

    clientId: bigint('client_id', { mode: 'number', unsigned: true })
      .notNull()
      .references(() => clients.id, { onDelete: 'restrict', onUpdate: 'cascade' }),

    /** Provider id from @client/shared CONNECTION_PROVIDERS (e.g. 'ga4'). */
    provider: varchar('provider', { length: 40 }).notNull(),

    status: mysqlEnum('status', clientConnectionStatus).notNull().default('pending'),

    /** AES-256-GCM base64 blobs (@client/shared/encryption). NEVER plaintext. */
    encryptedAccessToken: mediumtext('encrypted_access_token'),
    encryptedRefreshToken: mediumtext('encrypted_refresh_token'),
    encryptionKeyId: varchar('encryption_key_id', { length: 64 }),

    tokenExpiresAt: datetime('token_expires_at', { mode: 'date', fsp: 3 }),

    /** Granted OAuth scopes (string array). */
    scopesJson: json('scopes_json'),

    /** External provider account + property identifiers (e.g. GA4 property id). */
    externalAccountId: varchar('external_account_id', { length: 255 }),
    externalPropertyId: varchar('external_property_id', { length: 255 }),
    /** Raw provider account/property summary (e.g. GA4 accountSummaries). */
    externalMetadataJson: json('external_metadata_json'),

    /** Latest canonical core-metrics pull (sessions/users/conversions/views). */
    lastMetricsJson: json('last_metrics_json'),

    connectedAt: datetime('connected_at', { mode: 'date', fsp: 3 }),
    lastSyncedAt: datetime('last_synced_at', { mode: 'date', fsp: 3 }),
    errorMessage: varchar('error_message', { length: 1000 }),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
    updatedAt: datetime('updated_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),
  },
  (t) => ({
    clientProviderUq: unique('client_connections_client_provider_uq').on(t.clientId, t.provider),
    tenantProviderIdx: index('client_connections_tenant_provider_idx').on(t.tenantId, t.provider),
    statusUpdatedIdx: index('client_connections_status_updated_idx').on(t.status, t.updatedAt),
  })
);

export type ClientConnection = typeof clientConnections.$inferSelect;
export type NewClientConnection = typeof clientConnections.$inferInsert;
