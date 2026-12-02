/**
 * packages/db/src/client-connections.ts
 *
 * S176 Path DA — schema-adjacent helpers for the `client_connections` table.
 *
 * Tenant contract: @TenantScoped client. The writers set `tenant_id = client_id`
 * at INSERT (clients is the tenant-root; no BEFORE INSERT trigger — mirrors
 * client_meetings / testimonials / case_studies). SELECT/UPDATE/DELETE either
 * filter by `clientId` (per the require-tenant-scope rule) or route through
 * adminScopedQuery for the founder-only cross-client observability reads.
 *
 * Encryption contract: the encrypted_* columns hold opaque AES-256-GCM blobs.
 * This helper persists/returns them verbatim — encrypt()/decrypt() happen in
 * the caller (the manual-credential save action, an integration credential
 * reader) via
 * @client/shared/client-connection-crypto. NEVER log a token value here.
 */

import { adminScopedQuery } from '@client/shared';
import { and, desc, eq } from 'drizzle-orm';

import { db, clientConnections, clients } from './index';
import type { ClientConnection, ClientConnectionStatus } from './schema';

// ---------------------------------------------------------------------------
// UPSERT — called by the OAuth callback on a successful token exchange.
//   Keyed by the UNIQUE (client_id, provider). On conflict, refreshes the
//   token + external-id fields and flips status; preserves last_metrics_json
//   + last_synced_at (a re-connect shouldn't blow away the metrics cache).
// ---------------------------------------------------------------------------

export interface UpsertClientConnectionOptions {
  clientId: number;
  provider: string;
  status: ClientConnectionStatus;
  encryptedAccessToken: string | null;
  encryptedRefreshToken: string | null;
  encryptionKeyId: string | null;
  tokenExpiresAt: Date | null;
  scopes: readonly string[] | null;
  externalAccountId: string | null;
  externalPropertyId: string | null;
  externalMetadata: unknown | null;
  connectedAt: Date | null;
  now: Date;
}

export async function upsertClientConnection(opts: UpsertClientConnectionOptions): Promise<void> {
  const scopesJson = opts.scopes ? [...opts.scopes] : null;
  await db
    .insert(clientConnections)
    .values({
      tenantId: opts.clientId,
      clientId: opts.clientId,
      provider: opts.provider,
      status: opts.status,
      encryptedAccessToken: opts.encryptedAccessToken,
      encryptedRefreshToken: opts.encryptedRefreshToken,
      encryptionKeyId: opts.encryptionKeyId,
      tokenExpiresAt: opts.tokenExpiresAt,
      scopesJson,
      externalAccountId: opts.externalAccountId,
      externalPropertyId: opts.externalPropertyId,
      externalMetadataJson: opts.externalMetadata ?? null,
      connectedAt: opts.connectedAt,
      createdAt: opts.now,
      updatedAt: opts.now,
    })
    .onDuplicateKeyUpdate({
      set: {
        status: opts.status,
        encryptedAccessToken: opts.encryptedAccessToken,
        encryptedRefreshToken: opts.encryptedRefreshToken,
        encryptionKeyId: opts.encryptionKeyId,
        tokenExpiresAt: opts.tokenExpiresAt,
        scopesJson,
        externalAccountId: opts.externalAccountId,
        externalPropertyId: opts.externalPropertyId,
        externalMetadataJson: opts.externalMetadata ?? null,
        connectedAt: opts.connectedAt,
        // On reconnect, clear a prior error but keep the metrics cache.
        errorMessage: null,
        updatedAt: opts.now,
      },
    });
}

// ---------------------------------------------------------------------------
// READS
// ---------------------------------------------------------------------------

/** Single connection for a (client, provider). client-scoped (filters by clientId). */
export async function getClientConnection(opts: {
  clientId: number;
  provider: string;
}): Promise<ClientConnection | null> {
  const rows = await db
    .select()
    .from(clientConnections)
    .where(
      and(
        eq(clientConnections.clientId, opts.clientId),
        eq(clientConnections.provider, opts.provider)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

/** All connections for one client. client-scoped (filters by clientId). */
export async function listClientConnectionsByClient(clientId: number): Promise<ClientConnection[]> {
  return db
    .select()
    .from(clientConnections)
    .where(eq(clientConnections.clientId, clientId))
    .orderBy(clientConnections.provider);
}

/**
 * Every connection across all clients — founder-only observability read.
 * No clientId filter, so it routes through adminScopedQuery (audited bypass).
 */
export async function listAllClientConnections(limit = 200): Promise<ClientConnection[]> {
  return adminScopedQuery('admin.client_connections.list_all', async () =>
    db.select().from(clientConnections).orderBy(desc(clientConnections.updatedAt)).limit(limit)
  );
}

/** Only currently-connected rows — founder-only observability read. */
export async function listConnectedClientConnections(limit = 200): Promise<ClientConnection[]> {
  return adminScopedQuery('admin.client_connections.list_connected', async () =>
    db
      .select()
      .from(clientConnections)
      .where(eq(clientConnections.status, 'connected'))
      .orderBy(desc(clientConnections.updatedAt))
      .limit(limit)
  );
}

/**
 * S225 Path CO-D — the CONNECTED-CLIENT ROSTER source rows for the daily
 * team-guidance email. Every status='connected' connection whose client is
 * status='active', joined to the client name. Founder-only cross-client
 * observability read (no clientId filter → adminScopedQuery).
 *
 * The double filter is DELIBERATE belt-and-suspenders that respects the S224
 * CO-C deactivation cascade: a SUSPENDED client's connections are 'paused' and
 * a CLOSED client's are 'revoked', so `connectionStatus = 'connected'` already
 * excludes deactivated clients — but we ALSO gate on `clientStatus = 'active'`
 * so the linkage is explicit (and a stray 'connected' row under a non-active
 * client can never leak into the roster). The pure grouper
 * (`buildConnectedClientRoster`) re-asserts both statuses, so the exclusion is
 * unit-testable without a DB. Ordered newest-connected first so the cap keeps
 * the most relevant clients.
 */
export interface ActiveConnectedClientConnectionRow {
  clientId: number;
  clientName: string;
  clientStatus: string;
  provider: string;
  connectionStatus: string;
  connectedAt: Date | null;
}

export async function listActiveConnectedClientConnections(
  limit = 200
): Promise<ActiveConnectedClientConnectionRow[]> {
  return adminScopedQuery('admin.client_connections.list_active_connected', async () => {
    const rows = await db
      .select({
        clientId: clientConnections.clientId,
        clientName: clients.name,
        clientStatus: clients.status,
        provider: clientConnections.provider,
        connectionStatus: clientConnections.status,
        connectedAt: clientConnections.connectedAt,
      })
      .from(clientConnections)
      .innerJoin(clients, eq(clients.id, clientConnections.clientId))
      .where(and(eq(clientConnections.status, 'connected'), eq(clients.status, 'active')))
      .orderBy(desc(clientConnections.connectedAt))
      .limit(limit);
    return rows.map((r) => ({
      clientId: r.clientId,
      clientName: r.clientName,
      clientStatus: String(r.clientStatus),
      provider: r.provider,
      connectionStatus: String(r.connectionStatus),
      connectedAt: r.connectedAt,
    }));
  });
}

// ---------------------------------------------------------------------------
// PURGE / DELETION (S288) — the data-deletion + disconnect promise made true.
//
// The public Privacy Policy (§5.2/§6.1) and Data Deletion page promise that
// disconnecting a connection in the hub, revoking at the provider, or emailing
// us results in the stored access token AND the cached platform data being
// permanently deleted. The pre-S288 `revoke*` helpers nulled only the tokens
// and left the cached account metadata (external_metadata_json), the discovered
// ad-account ids (external_account_id/property), and the cached metrics
// (last_metrics_json) in place — so the promise was not honored. The shared
// purge set below nulls EVERY sensitive/cached column and tombstones the row to
// 'revoked' (the existing terminal status the hub already renders as
// "Disconnected"), keeping an auditable record that deletion happened.
//
// DOCTRINE NOTE — the opposite of write-safety.
// governs WRITES to a client's LIVE property (backup-before-mutate, never
// delete, one-action rollback). Deleting OUR stored copy of THEIR data at their
// request is the INVERSE: deletion is the goal, so there is deliberately NO
// backup-before-mutate and NO rollback — restoring purged data would violate
// the promise. The row tombstone + audit row are the only durable trace.
// ---------------------------------------------------------------------------

/**
 * The canonical purge column-set: NULL every column that holds a token, a cached
 * credential id, or cached platform data, and tombstone the row. Reused by every
 * deletion path (purgeClientConnection, the admin revoke action, the
 * client-hub disconnect, the Meta deauthorize + data-deletion callbacks, and the
 * client-close cascade) so "what a disconnect deletes" is defined in ONE place.
 * `updated_at` (+ the audit row each caller writes) is the 30-day retention clock
 * — no separate disconnected_at column is needed.
 */
function buildConnectionPurgeSet(now: Date) {
  return {
    status: 'revoked' as const,
    encryptedAccessToken: null,
    encryptedRefreshToken: null,
    encryptionKeyId: null,
    tokenExpiresAt: null,
    scopesJson: null,
    externalAccountId: null,
    externalPropertyId: null,
    externalMetadataJson: null,
    lastMetricsJson: null,
    lastSyncedAt: null,
    errorMessage: null,
    updatedAt: now,
  };
}

/**
 * PURGE one connection (client-hub disconnect / admin revoke / provider
 * deauthorize / data-deletion request). NULLs the stored access + refresh
 * tokens, the encryption key id, the cached metrics, the cached account
 * metadata, and the discovered account/property ids, and tombstones the row to
 * 'revoked'. Keyed by (clientId AND provider) so it can't escape the tenant by
 * id alone. IDEMPOTENT (a re-run simply re-nulls already-null columns) and
 * returns the affected-row count (0 = no such connection / already gone) for the
 * caller's audit payload. Does not delete the row — the tombstone + the caller's
 * audit row are the deletion record.
 */
export async function purgeClientConnection(opts: {
  clientId: number;
  provider: string;
  now: Date;
}): Promise<number> {
  const result = await db
    .update(clientConnections)
    .set(buildConnectionPurgeSet(opts.now))
    .where(
      and(
        eq(clientConnections.clientId, opts.clientId),
        eq(clientConnections.provider, opts.provider)
      )
    );
  return extractAffectedRows(result);
}

/**
 * Cross-client lookup of every connection for one provider — founder-only / system
 * observability read (no clientId filter → adminScopedQuery audited bypass). Used
 * by the Meta deauthorize + data-deletion callbacks to find the connection(s)
 * whose stored app-scoped user id matches the signed_request's user_id, so the
 * purge targets ONLY the right client(s). Returns just the id/clientId/status +
 * the external_metadata_json blob the matcher inspects — never a token value.
 */
export interface ConnectionPurgeMatchRow {
  id: number;
  clientId: number;
  status: ClientConnectionStatus;
  externalMetadataJson: unknown;
}

export async function listConnectionsByProviderForPurgeMatch(
  provider: string,
  limit = 500
): Promise<ConnectionPurgeMatchRow[]> {
  return adminScopedQuery('connections.purge_match.by_provider', async () => {
    const rows = await db
      .select({
        id: clientConnections.id,
        clientId: clientConnections.clientId,
        status: clientConnections.status,
        externalMetadataJson: clientConnections.externalMetadataJson,
      })
      .from(clientConnections)
      .where(eq(clientConnections.provider, provider))
      .limit(limit);
    return rows.map((r) => ({
      id: r.id,
      clientId: r.clientId,
      status: r.status as ClientConnectionStatus,
      externalMetadataJson: r.externalMetadataJson,
    }));
  });
}

/**
 * Drizzle's mysql2 driver returns `[ResultSetHeader, FieldPacket[]]` (or, in
 * some versions, a bare ResultSetHeader) for UPDATE; the affected-row count
 * lives at `.affectedRows`. Returns 0 on any shape mismatch (defensive — a
 * count of 0 is the safe, audit-truthful fallback).
 */
function extractAffectedRows(result: unknown): number {
  if (Array.isArray(result) && result.length >= 1) {
    const header = result[0] as { affectedRows?: number } | undefined;
    if (header && typeof header.affectedRows === 'number') return header.affectedRows;
  }
  if (result && typeof result === 'object' && 'affectedRows' in result) {
    const n = (result as { affectedRows: unknown }).affectedRows;
    if (typeof n === 'number') return n;
  }
  return 0;
}
