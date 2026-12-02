/**
 * apps/web/lib/admin/load-client-connections-overview.test.ts
 *
 * Coverage for the pruned connections-overview loader: row hydration
 * (client names + provider labels), KPI rollup, and the provider registry
 * pass-through.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  listAllClientConnections: vi.fn(),
  clientNameRows: [] as Array<{ id: number; name: string }>,
  vaultConfigured: true,
}));

import type * as DbModule from '@client/db';
import type * as SharedModule from '@client/shared';

vi.mock('@client/db', async (importOriginal) => {
  const actual = await importOriginal<typeof DbModule>();
  return {
    ...actual,
    listAllClientConnections: (limit?: number) => mocks.listAllClientConnections(limit),
    db: {
      select: () => ({
        from: () => ({
          where: () => Promise.resolve(mocks.clientNameRows),
        }),
      }),
    },
  };
});

vi.mock('@client/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedModule>();
  return {
    ...actual,
    isClientConnectionsVaultConfigured: () => mocks.vaultConfigured,
  };
});

import { loadClientConnectionsOverview } from './load-client-connections-overview';
import { CONNECTION_PROVIDERS } from './connection-providers';

function makeConnection(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    tenantId: 42,
    clientId: 42,
    provider: 'quickbooks',
    status: 'connected',
    encryptedAccessToken: 'blob',
    encryptedRefreshToken: null,
    encryptionKeyId: 'cc-dedicated-v1',
    tokenExpiresAt: null,
    scopesJson: null,
    externalAccountId: 'acct-1',
    externalPropertyId: null,
    externalMetadataJson: null,
    lastMetricsJson: null,
    connectedAt: new Date('2026-08-01T00:00:00Z'),
    lastSyncedAt: null,
    errorMessage: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.clientNameRows = [];
  mocks.vaultConfigured = true;
});

describe('loadClientConnectionsOverview', () => {
  it('hydrates client names + provider labels and rolls up KPIs', async () => {
    mocks.listAllClientConnections.mockResolvedValue([
      makeConnection({ id: 1, clientId: 42, provider: 'quickbooks', status: 'connected' }),
      makeConnection({
        id: 2,
        clientId: 42,
        provider: 'ms_graph',
        status: 'error',
        errorMessage: 'boom',
      }),
      makeConnection({ id: 3, clientId: 77, provider: 'unknown_provider', status: 'revoked' }),
    ]);
    mocks.clientNameRows = [{ id: 42, name: 'Example Client' }];

    const overview = await loadClientConnectionsOverview();

    expect(overview.rows).toHaveLength(3);
    expect(overview.rows[0]).toMatchObject({
      clientName: 'Example Client',
      providerLabel: 'QuickBooks',
      status: 'connected',
      externalAccountId: 'acct-1',
    });
    // Unknown account → placeholder name; unknown provider → raw id label.
    expect(overview.rows[2]).toMatchObject({
      clientName: 'account #77',
      providerLabel: 'unknown_provider',
    });

    expect(overview.kpis).toEqual({
      totalConnections: 3,
      connected: 1,
      errored: 1,
      vaultConfigured: true,
    });
  });

  it('passes the provider registry through (labels + kinds + dormancy)', async () => {
    mocks.listAllClientConnections.mockResolvedValue([]);
    const overview = await loadClientConnectionsOverview();
    expect(overview.providers).toHaveLength(CONNECTION_PROVIDERS.length);
    const quickbooks = overview.providers.find((p) => p.id === 'quickbooks');
    expect(quickbooks).toMatchObject({ label: 'QuickBooks', kind: 'oauth', active: false });
    const graph = overview.providers.find((p) => p.id === 'ms_graph');
    expect(graph).toMatchObject({ label: 'Microsoft 365 / Outlook', kind: 'oauth', active: false });
  });

  it('reports the vault as dormant when the encryption key is unset', async () => {
    mocks.listAllClientConnections.mockResolvedValue([]);
    mocks.vaultConfigured = false;
    const overview = await loadClientConnectionsOverview();
    expect(overview.kpis.vaultConfigured).toBe(false);
    expect(overview.rows).toEqual([]);
  });
});
