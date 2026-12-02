/**
 * apps/web/lib/admin/load-client-connections-overview.ts
 *
 * Loader for the /admin/connections observability surface. Reads
 * every client_connections row, hydrates client names, and reports
 * provider/vault dormancy so the operator can see at a glance what's
 * provisioned. Pure observability — the Server Actions live in the
 * sibling actions.ts.
 */

import { isClientConnectionsVaultConfigured } from '@client/shared';
import {
  db,
  clients,
  inArray,
  listAllClientConnections,
  type ClientConnection,
  type ClientConnectionStatus,
} from '@client/db';

import {
  CONNECTION_PROVIDERS,
  type ConnectionProviderKind,
  findConnectionProvider,
} from './connection-providers';

export const CLIENT_CONNECTIONS_OVERVIEW_LIMIT = 200;

export interface ClientConnectionRow {
  id: number;
  clientId: number;
  clientName: string;
  provider: string;
  providerLabel: string;
  status: ClientConnectionStatus;
  externalAccountId: string | null;
  externalPropertyId: string | null;
  connectedAt: Date | null;
  lastSyncedAt: Date | null;
  errorMessage: string | null;
}

export interface ProviderStatusRow {
  id: string;
  label: string;
  kind: ConnectionProviderKind;
  note: string;
  active: boolean;
}

export interface ClientConnectionsKpis {
  totalConnections: number;
  connected: number;
  errored: number;
  vaultConfigured: boolean;
}

export interface ClientConnectionsOverview {
  kpis: ClientConnectionsKpis;
  providers: ProviderStatusRow[];
  rows: ClientConnectionRow[];
}

export async function loadClientConnectionsOverview(): Promise<ClientConnectionsOverview> {
  const connections: ClientConnection[] = await listAllClientConnections(
    CLIENT_CONNECTIONS_OVERVIEW_LIMIT
  );

  // Hydrate client names (tenant-root: filter by clients.id).
  const clientIds = [...new Set(connections.map((c) => c.clientId))];
  const nameById = new Map<number, string>();
  if (clientIds.length > 0) {
    const nameRows = await db
      .select({ id: clients.id, name: clients.name })
      .from(clients)
      .where(inArray(clients.id, clientIds));
    for (const r of nameRows) nameById.set(r.id, r.name);
  }

  const rows: ClientConnectionRow[] = connections.map((c) => ({
    id: c.id,
    clientId: c.clientId,
    clientName: nameById.get(c.clientId) ?? `account #${c.clientId}`,
    provider: c.provider,
    providerLabel: findConnectionProvider(c.provider)?.label ?? c.provider,
    status: c.status,
    externalAccountId: c.externalAccountId ?? null,
    externalPropertyId: c.externalPropertyId ?? null,
    connectedAt: c.connectedAt ?? null,
    lastSyncedAt: c.lastSyncedAt ?? null,
    errorMessage: c.errorMessage ?? null,
  }));

  const providers: ProviderStatusRow[] = CONNECTION_PROVIDERS.map((p) => ({
    id: p.id,
    label: p.label,
    kind: p.kind,
    note: p.note,
    active: p.active,
  }));

  const kpis: ClientConnectionsKpis = {
    totalConnections: connections.length,
    connected: connections.filter((c) => c.status === 'connected').length,
    errored: connections.filter((c) => c.status === 'error').length,
    vaultConfigured: isClientConnectionsVaultConfigured(),
  };

  return { kpis, providers, rows };
}
