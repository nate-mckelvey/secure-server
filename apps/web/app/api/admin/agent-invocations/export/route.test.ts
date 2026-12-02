/**
 * Unit tests for the S82 /api/admin/agent-invocations/export route handler.
 *
 * Coverage:
 *   - Happy path: route calls loader with includeAllRows + skipKpis and
 *     hands off to serveExport with correct columns / resource / period /
 *     founder / filters / requestUrl
 *   - Auth gate: requireDataStreamAccess called with '/admin/agent-invocations'
 *     (NOT the export URL)
 *
 * S78 codification applied: vi.mock all transitive @/ aliases the route
 * handler imports (egress helper, auth helper, audit log, loader). The
 * egress helper has its own dedicated unit tests at
 * apps/web/lib/admin/_lib/serve-export.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const ai = vi.hoisted(() => ({ enabled: true }));

vi.mock('@/lib/ai-surfaces', () => ({
  notFoundWhileAiOff: () => {
    if (!ai.enabled) throw new Error('NEXT_NOT_FOUND');
  },
}));

vi.mock('@/lib/auth-helpers', () => ({
  requireDataStreamAccess: vi.fn(),
}));

vi.mock('@/lib/admin/_lib/serve-export', () => ({
  serveExport: vi.fn(),
  parseExportFormat: (raw: string | null | undefined) => (raw === 'json' ? 'json' : 'csv'),
  EXPORT_MAX_ROWS: 10000,
}));

import type * as LoadAgentInvocationsModule from '@/lib/admin/load-agent-invocations-overview';
vi.mock('@/lib/admin/load-agent-invocations-overview', async (importOriginal) => {
  const actual = await importOriginal<typeof LoadAgentInvocationsModule>();
  return {
    ...actual,
    loadAgentInvocationsOverview: vi.fn(),
  };
});

import { requireDataStreamAccess } from '@/lib/auth-helpers';
import { serveExport } from '@/lib/admin/_lib/serve-export';
import { loadAgentInvocationsOverview } from '@/lib/admin/load-agent-invocations-overview';
import type { FounderUser } from '@/lib/auth-helpers';

import { GET } from './route';

const requireDataStreamAccessMock = requireDataStreamAccess as ReturnType<typeof vi.fn>;
const serveExportMock = serveExport as ReturnType<typeof vi.fn>;
const loadMock = loadAgentInvocationsOverview as ReturnType<typeof vi.fn>;

const founder: FounderUser = {
  id: 1,
  email: 'alex@example.com',
  name: 'Alex',
  role: 'founder',
};

beforeEach(() => {
  ai.enabled = true;
  requireDataStreamAccessMock.mockReset();
  serveExportMock.mockReset();
  loadMock.mockReset();
  requireDataStreamAccessMock.mockResolvedValue(founder);
  serveExportMock.mockResolvedValue(new Response('ok', { status: 200 }));
});

describe('GET /api/admin/agent-invocations/export', () => {
  it('happy path: loader called with includeAllRows + skipKpis; serveExport called with correct options', async () => {
    loadMock.mockResolvedValue({
      filters: {
        period: {
          preset: 'trailing_30d',
          periodStart: new Date('2026-04-15T00:00:00Z'),
          periodEnd: new Date('2026-05-15T00:00:00Z'),
        },
        page: 1,
        pageSize: 100,
      },
      kpis: {} as never,
      rows: [],
      totalCount: 0,
    });

    await GET(
      new Request(
        'https://example.com/api/admin/agent-invocations/export?format=csv&period=trailing_30d'
      )
    );

    expect(loadMock).toHaveBeenCalledTimes(1);
    const loaderArgs = loadMock.mock.calls[0]![0];
    expect(loaderArgs.includeAllRows).toBe(true);
    expect(loaderArgs.skipKpis).toBe(true);

    expect(serveExportMock).toHaveBeenCalledTimes(1);
    const opts = serveExportMock.mock.calls[0]![0];
    expect(opts.format).toBe('csv');
    expect(opts.resource).toBe('agent-invocations');
    expect(opts.period).toBe('trailing_30d');
    expect(opts.founder).toEqual(founder);
    expect(opts.totalCount).toBe(0);
    expect(opts.columns.length).toBeGreaterThan(10);
    expect(opts.filters.period).toBe('trailing_30d');
    expect(opts.requestUrl).toContain('/api/admin/agent-invocations/export');
  });

  it('auth gate: requireDataStreamAccess called with /admin/agent-invocations (NOT the export URL)', async () => {
    loadMock.mockResolvedValue({
      filters: {
        period: {
          preset: 'trailing_30d',
          periodStart: new Date(),
          periodEnd: new Date(),
        },
        page: 1,
        pageSize: 100,
      },
      kpis: {} as never,
      rows: [],
      totalCount: 0,
    });

    await GET(new Request('https://example.com/api/admin/agent-invocations/export?format=csv'));

    expect(requireDataStreamAccessMock).toHaveBeenCalledWith('/admin/agent-invocations');
  });
  it('LOAD-BEARING: 404s while AI is off, after the access gate, without loading anything', async () => {
    ai.enabled = false;
    await expect(GET(new Request('https://portal.test/export'))).rejects.toThrow('NEXT_NOT_FOUND');
    expect(requireDataStreamAccess).toHaveBeenCalled();
    expect(serveExport).not.toHaveBeenCalled();
  });
});
