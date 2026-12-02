/**
 * Unit tests for the S82 canonical egress helper.
 *
 * Coverage:
 *   - escapeCsvField (12 cases): null / undefined / empty string / Number /
 *     boolean / Date ISO / bigint / contains-comma / contains-double-quote /
 *     contains-newline / contains-CRLF / Unicode / 10KB long
 *   - renderCsv (3 cases): empty rows → header-only / 1 row / multiple rows
 *     with mixed types + UTF-8 BOM at start + CRLF separators
 *   - renderJson (3 cases): empty array / array w/ Date+bigint / 2-space indent
 *   - buildExportFilename (3 cases): trailing_30d / current_month / custom
 *   - serveExport (5 cases): CSV happy path with audit-log payload assertion +
 *     content-type + content-disposition / JSON happy path / HTTP 413 over cap
 *     with structured body / audit-log defense-in-depth (no row contents) /
 *     instanceof Response
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/audit-log', () => ({
  auditLog: vi.fn(),
}));

import { auditLog } from '@/lib/audit-log';
import type { FounderUser } from '@/lib/auth-helpers';
import {
  escapeCsvField,
  renderCsv,
  renderJson,
  buildExportFilename,
  serveExport,
  parseExportFormat,
  EXPORT_MAX_ROWS,
  type ExportColumn,
} from './serve-export';

const auditLogMock = auditLog as ReturnType<typeof vi.fn>;

const founder: FounderUser = {
  id: 1,
  email: 'alex@example.com',
  name: 'Alex',
  role: 'founder',
};

beforeEach(() => {
  auditLogMock.mockReset();
  auditLogMock.mockResolvedValue(undefined);
});

// ---------------------------------------------------------------------------
// escapeCsvField — RFC 4180 strict
// ---------------------------------------------------------------------------

describe('escapeCsvField', () => {
  it('null → empty quoted field', () => {
    expect(escapeCsvField(null)).toBe('""');
  });

  it('undefined → empty quoted field', () => {
    expect(escapeCsvField(undefined)).toBe('""');
  });

  it('empty string → empty quoted field', () => {
    expect(escapeCsvField('')).toBe('""');
  });

  it('number is stringified', () => {
    expect(escapeCsvField(42)).toBe('"42"');
    expect(escapeCsvField(3.14)).toBe('"3.14"');
  });

  it('boolean is stringified', () => {
    expect(escapeCsvField(true)).toBe('"true"');
    expect(escapeCsvField(false)).toBe('"false"');
  });

  it('Date → ISO 8601 string', () => {
    const d = new Date('2026-05-15T12:34:56.000Z');
    expect(escapeCsvField(d)).toBe('"2026-05-15T12:34:56.000Z"');
  });

  it('bigint is stringified', () => {
    expect(escapeCsvField(BigInt('9007199254740993'))).toBe('"9007199254740993"');
  });

  it('LOAD-BEARING (S10): text that would run as a formula is prefixed with a quote', () => {
    expect(escapeCsvField('=HYPERLINK("http://evil","click")')).toBe(
      `"'=HYPERLINK(""http://evil"",""click"")"`
    );
    expect(escapeCsvField('+1+1')).toBe(`"'+1+1"`);
    expect(escapeCsvField('-2+3')).toBe(`"'-2+3"`);
    expect(escapeCsvField('@SUM(A1)')).toBe(`"'@SUM(A1)"`);
    expect(escapeCsvField('\t=1')).toBe(`"'\t=1"`);
    expect(escapeCsvField('\r=1')).toBe(`"'\r=1"`);
  });

  it('S10: numbers and numeric text are left alone, as is text with a trigger mid-string', () => {
    expect(escapeCsvField(-42)).toBe('"-42"');
    expect(escapeCsvField('-12.50')).toBe('"-12.50"');
    expect(escapeCsvField('+3')).toBe('"+3"');
    expect(escapeCsvField('-1e5')).toBe('"-1e5"');
    expect(escapeCsvField('a=b')).toBe('"a=b"');
    expect(escapeCsvField('user@example.com')).toBe('"user@example.com"');
  });

  it('contains-comma is preserved inside quotes', () => {
    expect(escapeCsvField('foo, bar')).toBe('"foo, bar"');
  });

  it('contains-double-quote is escaped by doubling', () => {
    expect(escapeCsvField('he said "hi"')).toBe('"he said ""hi"""');
  });

  it('contains-newline is preserved inside quotes (LF)', () => {
    expect(escapeCsvField('line1\nline2')).toBe('"line1\nline2"');
  });

  it('contains-CRLF is preserved inside quotes', () => {
    expect(escapeCsvField('line1\r\nline2')).toBe('"line1\r\nline2"');
  });

  it('Unicode (smart quotes, em-dash, emoji) flows through unchanged', () => {
    expect(escapeCsvField('café — “smart”')).toBe('"café — “smart”"');
  });

  it('10KB long string is preserved', () => {
    const s = 'a'.repeat(10_000);
    expect(escapeCsvField(s)).toBe(`"${s}"`);
  });
});

// ---------------------------------------------------------------------------
// renderCsv
// ---------------------------------------------------------------------------

describe('renderCsv', () => {
  interface SampleRow {
    id: number;
    name: string;
    createdAt: Date;
  }
  const columns: ExportColumn<SampleRow>[] = [
    { header: 'ID', path: (r) => r.id },
    { header: 'Name', path: (r) => r.name },
    { header: 'Created', path: (r) => r.createdAt },
  ];

  it('empty rows → BOM + header-only', () => {
    const out = renderCsv(columns, []);
    expect(out.charCodeAt(0)).toBe(0xfeff); // UTF-8 BOM
    expect(out).toBe('﻿"ID","Name","Created"');
  });

  it('1 row with mixed types', () => {
    const out = renderCsv(columns, [
      { id: 42, name: 'foo, bar', createdAt: new Date('2026-05-15T00:00:00.000Z') },
    ]);
    expect(out).toBe('﻿"ID","Name","Created"\r\n"42","foo, bar","2026-05-15T00:00:00.000Z"');
  });

  it('multiple rows separated by CRLF', () => {
    const out = renderCsv(columns, [
      { id: 1, name: 'a', createdAt: new Date('2026-01-01T00:00:00.000Z') },
      { id: 2, name: 'b', createdAt: new Date('2026-01-02T00:00:00.000Z') },
    ]);
    const lines = out.replace(/^\uFEFF/, '').split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('"ID","Name","Created"');
    expect(lines[1]).toBe('"1","a","2026-01-01T00:00:00.000Z"');
    expect(lines[2]).toBe('"2","b","2026-01-02T00:00:00.000Z"');
  });
});

// ---------------------------------------------------------------------------
// renderJson
// ---------------------------------------------------------------------------

describe('renderJson', () => {
  it('empty array → "[]"', () => {
    expect(renderJson([])).toBe('[]');
  });

  it('serializes bigint as string', () => {
    const out = renderJson([{ amount: BigInt('123456789012345') }]);
    expect(out).toContain('"123456789012345"');
  });

  it('2-space indent + Date serialized via toJSON', () => {
    const out = renderJson([{ at: new Date('2026-05-15T12:00:00.000Z') }]);
    expect(out).toContain('\n  {\n    "at": "2026-05-15T12:00:00.000Z"\n  }');
  });
});

// ---------------------------------------------------------------------------
// buildExportFilename
// ---------------------------------------------------------------------------

describe('buildExportFilename', () => {
  it('trailing_30d preset', () => {
    const now = new Date('2026-05-15T14:00:00.000Z');
    expect(buildExportFilename('agent-invocations', 'trailing_30d', 'csv', now)).toBe(
      'agent-invocations-trailing_30d-2026-05-15.csv'
    );
  });

  it('current_month preset, JSON', () => {
    const now = new Date('2026-05-01T00:00:00.000Z');
    expect(buildExportFilename('margin-reports', 'current_month', 'json', now)).toBe(
      'margin-reports-current_month-2026-05-01.json'
    );
  });

  it('zero-pads single-digit month and day', () => {
    const now = new Date('2026-01-09T00:00:00.000Z');
    expect(buildExportFilename('mcp-api-keys', 'trailing_30d', 'csv', now)).toBe(
      'mcp-api-keys-trailing_30d-2026-01-09.csv'
    );
  });
});

// ---------------------------------------------------------------------------
// serveExport (integration with audit-log mock)
// ---------------------------------------------------------------------------

describe('serveExport', () => {
  interface RowShape {
    id: number;
    email: string;
  }
  const columns: ExportColumn<RowShape>[] = [
    { header: 'ID', path: (r) => r.id },
    { header: 'Email', path: (r) => r.email },
  ];
  const now = new Date('2026-05-15T00:00:00.000Z');

  it('CSV happy path: writes audit log, returns Response with text/csv + Content-Disposition', async () => {
    const rows: RowShape[] = [
      { id: 1, email: 'a@example.com' },
      { id: 2, email: 'b@example.com' },
    ];
    const response = await serveExport({
      format: 'csv',
      columns,
      rows,
      totalCount: 2,
      resource: 'agent-invocations',
      period: 'trailing_30d',
      founder,
      filters: { period: 'trailing_30d', agentId: 'foo' },
      requestUrl: 'https://example.com/api/admin/agent-invocations/export?format=csv',
      suggestedNarrowing: 'Narrow the period.',
      now,
    });

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(response.headers.get('Content-Disposition')).toBe(
      'attachment; filename="agent-invocations-trailing_30d-2026-05-15.csv"'
    );

    // Raw-byte check for the UTF-8 BOM (response.text() strips BOMs per
    // the WHATWG fetch spec; arrayBuffer preserves them).
    const buf = new Uint8Array(await response.arrayBuffer());
    expect(buf[0]).toBe(0xef);
    expect(buf[1]).toBe(0xbb);
    expect(buf[2]).toBe(0xbf);
    const body = new TextDecoder('utf-8').decode(buf);
    expect(body).toContain('"ID","Email"');
    expect(body).toContain('"1","a@example.com"');

    expect(auditLogMock).toHaveBeenCalledTimes(1);
    const call = auditLogMock.mock.calls[0]![0];
    expect(call.actionType).toBe('admin.agent_invocations.export');
    expect(call.actorUserId).toBe(1);
    expect(call.payload).toMatchObject({
      format: 'csv',
      filename: 'agent-invocations-trailing_30d-2026-05-15.csv',
      rowCount: 2,
      totalCount: 2,
      overCap: false,
      filters: { period: 'trailing_30d', agentId: 'foo' },
      requestUrl: 'https://example.com/api/admin/agent-invocations/export?format=csv',
    });
    expect(call.auditReason).toContain('alex@example.com');
  });

  it('JSON happy path: returns application/json with rows + Content-Disposition', async () => {
    const rows: RowShape[] = [{ id: 7, email: 'x@example.com' }];
    const response = await serveExport({
      format: 'json',
      columns,
      rows,
      totalCount: 1,
      resource: 'margin-reports',
      period: 'current_month',
      founder,
      filters: { period: 'current_month' },
      requestUrl: 'https://example.com/api/admin/margin-reports/export?format=json',
      suggestedNarrowing: 'Narrow the period.',
      now,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('Content-Disposition')).toBe(
      'attachment; filename="margin-reports-current_month-2026-05-15.json"'
    );
    const parsed = JSON.parse(await response.text());
    expect(parsed).toEqual([{ id: 7, email: 'x@example.com' }]);
  });

  it('HTTP 413 when totalCount > EXPORT_MAX_ROWS', async () => {
    const response = await serveExport({
      format: 'csv',
      columns,
      rows: [],
      totalCount: EXPORT_MAX_ROWS + 1,
      resource: 'agent-invocations',
      period: 'trailing_30d',
      founder,
      filters: { period: 'trailing_30d' },
      requestUrl: 'https://example.com/api/admin/agent-invocations/export?format=csv',
      suggestedNarrowing: 'Try trailing_30d → current_month.',
      now,
    });

    expect(response.status).toBe(413);
    expect(response.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    const parsed = JSON.parse(await response.text());
    expect(parsed).toEqual({
      error: 'export_row_cap_exceeded',
      totalCount: EXPORT_MAX_ROWS + 1,
      cap: EXPORT_MAX_ROWS,
      suggestedNarrowing: 'Try trailing_30d → current_month.',
    });

    // Audit row STILL written for 413 (the attempted export is auditable).
    expect(auditLogMock).toHaveBeenCalledTimes(1);
    const call = auditLogMock.mock.calls[0]![0];
    expect(call.payload).toMatchObject({
      overCap: true,
      rowCount: EXPORT_MAX_ROWS,
      totalCount: EXPORT_MAX_ROWS + 1,
    });
  });

  it('audit-log defense-in-depth: payload does NOT contain row contents (PII)', async () => {
    const rows: RowShape[] = [
      { id: 1, email: 'sensitive_pii@example.com' },
      { id: 2, email: 'another_pii@example.com' },
    ];
    await serveExport({
      format: 'csv',
      columns,
      rows,
      totalCount: 2,
      resource: 'agent-invocations',
      period: 'trailing_30d',
      founder,
      filters: { period: 'trailing_30d' },
      requestUrl: 'https://example.com/api/admin/agent-invocations/export?format=csv',
      suggestedNarrowing: 'Narrow the period.',
      now,
    });

    const call = auditLogMock.mock.calls[0]![0];
    const serialized = JSON.stringify(call.payload);
    expect(serialized).not.toContain('sensitive_pii@example.com');
    expect(serialized).not.toContain('another_pii@example.com');
  });

  it('returns a web-standard Response (not NextResponse)', async () => {
    const response = await serveExport({
      format: 'csv',
      columns,
      rows: [{ id: 1, email: 'x@example.com' }],
      totalCount: 1,
      resource: 'agent-invocations',
      period: 'trailing_30d',
      founder,
      filters: {},
      requestUrl: 'https://example.com/api/admin/agent-invocations/export?format=csv',
      suggestedNarrowing: '',
      now,
    });
    expect(response).toBeInstanceOf(Response);
  });
});

// ---------------------------------------------------------------------------
// parseExportFormat
// ---------------------------------------------------------------------------

describe('parseExportFormat', () => {
  it("returns 'csv' as default for null/undefined/empty", () => {
    expect(parseExportFormat(null)).toBe('csv');
    expect(parseExportFormat(undefined)).toBe('csv');
    expect(parseExportFormat('')).toBe('csv');
  });

  it("returns 'json' only for exact match", () => {
    expect(parseExportFormat('json')).toBe('json');
    expect(parseExportFormat('JSON')).toBe('csv');
    expect(parseExportFormat('csv')).toBe('csv');
    expect(parseExportFormat('unknown')).toBe('csv');
  });
});
