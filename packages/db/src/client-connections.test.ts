/**
 * packages/db/src/client-connections.test.ts
 *
 * Unit coverage for the client-connection helpers. Mocks ./index (the db
 * update chain) + drizzle-orm + @client/shared, mirroring the S97
 * account-security-tokens.test.ts vi.hoisted + vi.mock pattern. The
 * assertions that matter: purge clears every token and cached column, and
 * the affected-row count is read from both mysql2 result shapes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  setSpy: vi.fn(),
  whereSpy: vi.fn(),
  updateReturn: vi.fn(),
  selectWhereSpy: vi.fn(),
  selectReturn: vi.fn(),
}));

vi.mock('./index', () => ({
  db: {
    update: () => ({
      set: (payload: unknown) => {
        mocks.setSpy(payload);
        return {
          where: (cond: unknown) => {
            mocks.whereSpy(cond);
            return mocks.updateReturn();
          },
        };
      },
    }),
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: (cond: unknown) => {
            mocks.selectWhereSpy(cond);
            return {
              orderBy: () => ({
                limit: () => mocks.selectReturn(),
              }),
            };
          },
        }),
        // Non-join read path (listConnectionsByProviderForPurgeMatch).
        where: (cond: unknown) => {
          mocks.selectWhereSpy(cond);
          return { limit: () => mocks.selectReturn() };
        },
      }),
    }),
  },
  // Plain-string column refs (not Symbols) so a JSON.stringify of the captured
  // WHERE condition can assert WHICH column was filtered/keyed on.
  clientConnections: {
    id: 'cc.id',
    clientId: 'cc.clientId',
    status: 'cc.status',
    provider: 'cc.provider',
    connectedAt: 'cc.connectedAt',
    externalMetadataJson: 'cc.externalMetadataJson',
  },
  clients: {
    id: 'clients.id',
    name: 'clients.name',
    status: 'clients.status',
  },
}));

vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ __and__: args }),
  eq: (col: unknown, val: unknown) => ({ __eq__: [col, val] }),
  ne: (col: unknown, val: unknown) => ({ __ne__: [col, val] }),
  desc: (col: unknown) => ({ __desc__: col }),
}));

vi.mock('@client/shared', () => ({
  adminScopedQuery: (_opts: unknown, fn: () => Promise<unknown>) => fn(),
}));

import {
  listActiveConnectedClientConnections,
  listConnectionsByProviderForPurgeMatch,
  purgeClientConnection,
} from './client-connections';

/** Every column the shared purge set must NULL (S288 — the deletion promise). */
const PURGED_NULL_COLUMNS = [
  'encryptedAccessToken',
  'encryptedRefreshToken',
  'encryptionKeyId',
  'tokenExpiresAt',
  'scopesJson',
  'externalAccountId',
  'externalPropertyId',
  'externalMetadataJson',
  'lastMetricsJson',
  'lastSyncedAt',
  'errorMessage',
] as const;

const NOW = new Date('2026-06-08T00:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('purgeClientConnection (S288)', () => {
  it('NULLs every sensitive + cached column, tombstones to revoked, returns the count', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 1 }]);
    const n = await purgeClientConnection({ clientId: 7, provider: 'meta', now: NOW });
    expect(n).toBe(1);
    const payload = mocks.setSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload.status).toBe('revoked');
    expect(payload.updatedAt).toBe(NOW);
    for (const col of PURGED_NULL_COLUMNS) {
      expect(payload[col]).toBeNull();
    }
    // Keyed by BOTH clientId AND provider (can't escape the tenant by id alone).
    const cond = JSON.stringify(mocks.whereSpy.mock.calls[0]![0]);
    expect(cond).toContain('__and__');
    expect(cond).toContain('"cc.clientId"');
    expect(cond).toContain('"cc.provider"');
  });

  it('is idempotent — a no-match purge returns 0 (already deleted)', async () => {
    mocks.updateReturn.mockResolvedValue([{ affectedRows: 0 }]);
    const n = await purgeClientConnection({ clientId: 7, provider: 'meta', now: NOW });
    expect(n).toBe(0);
  });
});

describe('listConnectionsByProviderForPurgeMatch (S288)', () => {
  it('reads every row for one provider (admin-scoped) and maps id/clientId/status/metadata', async () => {
    mocks.selectReturn.mockResolvedValue([
      {
        id: 1,
        clientId: 7,
        status: 'connected',
        externalMetadataJson: { appScopedUserId: 'u1' },
      },
    ]);
    const rows = await listConnectionsByProviderForPurgeMatch('meta');
    expect(rows).toEqual([
      { id: 1, clientId: 7, status: 'connected', externalMetadataJson: { appScopedUserId: 'u1' } },
    ]);
    // Filtered by provider (no clientId filter — that's the audited admin bypass).
    const cond = JSON.stringify(mocks.selectWhereSpy.mock.calls[0]![0]);
    expect(cond).toContain('"cc.provider"');
  });
});

describe('listActiveConnectedClientConnections (S225 Path CO-D)', () => {
  it('filters connected connections under active clients and maps the rows', async () => {
    const connectedAt = new Date('2026-06-08T11:00:00.000Z');
    mocks.selectReturn.mockResolvedValue([
      {
        clientId: 1,
        clientName: 'Acme Co',
        clientStatus: 'active',
        provider: 'quickbooks',
        connectionStatus: 'connected',
        connectedAt,
      },
    ]);
    const rows = await listActiveConnectedClientConnections();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      clientId: 1,
      clientName: 'Acme Co',
      clientStatus: 'active',
      provider: 'quickbooks',
      connectionStatus: 'connected',
      connectedAt,
    });
    // The WHERE gates on BOTH connection status='connected' AND client
    // status='active' (the S224 CO-C deactivation linkage).
    const cond = JSON.stringify(mocks.selectWhereSpy.mock.calls[0]![0]);
    expect(cond).toContain('connected');
    expect(cond).toContain('active');
  });

  it('returns an empty array when no rows match', async () => {
    mocks.selectReturn.mockResolvedValue([]);
    expect(await listActiveConnectedClientConnections()).toEqual([]);
  });
});

describe('affected-row extraction', () => {
  it('tolerates the bare ResultSetHeader shape and returns 0 on a shape mismatch', async () => {
    mocks.updateReturn.mockResolvedValueOnce({ affectedRows: 5 }); // bare header
    expect(await purgeClientConnection({ clientId: 1, provider: 'quickbooks', now: NOW })).toBe(5);
    mocks.updateReturn.mockResolvedValueOnce(undefined); // unknown shape → 0
    expect(await purgeClientConnection({ clientId: 1, provider: 'quickbooks', now: NOW })).toBe(0);
  });
});
