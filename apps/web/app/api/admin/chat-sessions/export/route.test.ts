/**
 * S84 — Unit tests for the /api/admin/chat-sessions/export route handler.
 * Clones S82 agent-invocations export route test verbatim.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const ai = vi.hoisted(() => ({ enabled: true }));

vi.mock('@/lib/ai-surfaces', () => ({
  notFoundWhileAiOff: () => {
    if (!ai.enabled) throw new Error('NEXT_NOT_FOUND');
  },
}));

vi.mock('@/lib/auth-helpers', () => ({
  requireFounder: vi.fn(),
}));

vi.mock('@/lib/admin/_lib/serve-export', () => ({
  serveExport: vi.fn(),
  parseExportFormat: (raw: string | null | undefined) => (raw === 'json' ? 'json' : 'csv'),
  EXPORT_MAX_ROWS: 10000,
}));

import type * as LoadChatSessionsModule from '@/lib/admin/load-chat-sessions-overview';
vi.mock('@/lib/admin/load-chat-sessions-overview', async (importOriginal) => {
  const actual = await importOriginal<typeof LoadChatSessionsModule>();
  return {
    ...actual,
    loadChatSessionsOverview: vi.fn(),
  };
});

import { requireFounder } from '@/lib/auth-helpers';
import { serveExport } from '@/lib/admin/_lib/serve-export';
import { loadChatSessionsOverview } from '@/lib/admin/load-chat-sessions-overview';
import type { FounderUser } from '@/lib/auth-helpers';

import { GET } from './route';

const requireFounderMock = requireFounder as ReturnType<typeof vi.fn>;
const serveExportMock = serveExport as ReturnType<typeof vi.fn>;
const loadMock = loadChatSessionsOverview as ReturnType<typeof vi.fn>;

const founder: FounderUser = {
  id: 1,
  email: 'alex@example.com',
  name: 'Alex',
  role: 'founder',
};

beforeEach(() => {
  ai.enabled = true;
  requireFounderMock.mockReset();
  serveExportMock.mockReset();
  loadMock.mockReset();
  requireFounderMock.mockResolvedValue(founder);
  serveExportMock.mockResolvedValue(new Response('ok', { status: 200 }));
});

describe('GET /api/admin/chat-sessions/export', () => {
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
        'https://example.com/api/admin/chat-sessions/export?format=csv&period=trailing_30d'
      )
    );

    expect(loadMock).toHaveBeenCalledTimes(1);
    const loaderArgs = loadMock.mock.calls[0]![0];
    expect(loaderArgs.includeAllRows).toBe(true);
    expect(loaderArgs.skipKpis).toBe(true);

    expect(serveExportMock).toHaveBeenCalledTimes(1);
    const opts = serveExportMock.mock.calls[0]![0];
    expect(opts.format).toBe('csv');
    expect(opts.resource).toBe('chat-sessions');
    expect(opts.period).toBe('trailing_30d');
    expect(opts.founder).toEqual(founder);
    expect(opts.totalCount).toBe(0);
    expect(opts.columns.length).toBeGreaterThan(10);
    expect(opts.filters.period).toBe('trailing_30d');
    expect(opts.requestUrl).toContain('/api/admin/chat-sessions/export');
  });

  it('auth gate: requireFounder called with /admin/chat-sessions (NOT the export URL)', async () => {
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

    await GET(new Request('https://example.com/api/admin/chat-sessions/export?format=csv'));

    expect(requireFounderMock).toHaveBeenCalledWith('/admin/chat-sessions');
  });
  it('LOAD-BEARING: 404s while AI is off, after the access gate, without loading anything', async () => {
    ai.enabled = false;
    await expect(GET(new Request('https://portal.test/export'))).rejects.toThrow('NEXT_NOT_FOUND');
    expect(requireFounder).toHaveBeenCalled();
    expect(serveExport).not.toHaveBeenCalled();
  });
});
