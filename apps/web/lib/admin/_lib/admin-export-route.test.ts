import { describe, it, expect, vi, beforeEach } from 'vitest';

const audit = vi.hoisted(() => ({ auditLog: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit-log', () => audit);

import {
  createAdminExportRoute,
  exportError,
  exportPlan,
  firstValueSearchParams,
} from './admin-export-route';
import { EXPORT_MAX_ROWS, type ExportColumn } from './serve-export';

interface Row {
  name: string;
}
const COLUMNS: ExportColumn<Row>[] = [{ header: 'Name', path: (r) => r.name }];
const ACTOR = { id: 7, email: 'ops@client.test' };

beforeEach(() => {
  audit.auditLog.mockClear();
});

function route(plan: Parameters<typeof createAdminExportRoute>[0]['plan']) {
  return createAdminExportRoute({
    authorize: async () => ACTOR,
    resource: 'widgets',
    suggestedNarrowing: 'Narrow it.',
    plan,
  });
}

describe('createAdminExportRoute', () => {
  it('serves the plan as an audited CSV download with S10-safe cells', async () => {
    const GET = route(async () =>
      exportPlan({
        columns: COLUMNS,
        rows: [{ name: '=cmd|"/c calc"!A1' }, { name: 'Acme' }],
        period: 'run-3',
        filters: { runId: 3 },
      })
    );
    const res = await GET(new Request('https://portal.test/api/admin/widgets/export?run=3'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/widgets-run-3-\d{4}-\d{2}-\d{2}\.csv/);
    const body = await res.text();
    expect(body).toContain(`"'=cmd|""/c calc""!A1"`);
    expect(body).toContain('"Acme"');
    expect(audit.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'admin.widgets.export',
        actorUserId: 7,
        payload: expect.objectContaining({ rowCount: 2, filters: { runId: 3 } }),
      })
    );
  });

  it('serves JSON when asked, and the plan may override the resource', async () => {
    const GET = route(async ({ format }) =>
      exportPlan({
        columns: COLUMNS,
        rows: [{ name: 'Acme' }],
        period: format,
        filters: {},
        resource: 'widgets-structural',
      })
    );
    const res = await GET(new Request('https://portal.test/x?format=json'));
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(JSON.parse(await res.text())).toEqual([{ name: 'Acme' }]);
    expect(audit.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({ actionType: 'admin.widgets_structural.export' })
    );
  });

  it('runs the gate first; a refused gate never reaches the plan', async () => {
    const plan = vi.fn();
    const GET = createAdminExportRoute({
      authorize: async () => {
        throw new Error('NEXT_NOT_FOUND');
      },
      resource: 'widgets',
      suggestedNarrowing: '',
      plan,
    });
    await expect(GET(new Request('https://portal.test/x'))).rejects.toThrow('NEXT_NOT_FOUND');
    expect(plan).not.toHaveBeenCalled();
  });

  it('passes a plan-level error response straight through, unaudited', async () => {
    const GET = route(async () => exportError(404, 'run_not_found'));
    const res = await GET(new Request('https://portal.test/x'));
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: 'run_not_found' });
    expect(audit.auditLog).not.toHaveBeenCalled();
  });

  it('answers 413 over the row cap (audited), never a truncated file', async () => {
    const rows = Array.from({ length: EXPORT_MAX_ROWS + 1 }, (_, i) => ({ name: `r${i}` }));
    const GET = route(async () =>
      exportPlan({ columns: COLUMNS, rows, period: 'all', filters: {} })
    );
    const res = await GET(new Request('https://portal.test/x'));
    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toMatchObject({
      error: 'export_row_cap_exceeded',
      totalCount: EXPORT_MAX_ROWS + 1,
    });
    expect(audit.auditLog).toHaveBeenCalledOnce();
  });
});

describe('firstValueSearchParams', () => {
  it('keeps the first value of a repeated key', () => {
    expect(firstValueSearchParams(new URL('https://x.test/?a=1&a=2&b=3'))).toEqual({
      a: '1',
      b: '3',
    });
  });
});
