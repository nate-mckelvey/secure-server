/**
 * apps/web/lib/admin/_lib/serve-export.ts
 *
 * P15-65f-admin-egress / S82 — Canonical CSV/JSON egress helper for the
 * /admin/* observability surfaces. Pioneered at S82 across 5 surfaces
 * simultaneously (mcp-api-keys S77 / margin-reports S78 / delivery-events-
 * ledger S79 / brand-os-reports S80 / agent-invocations S81) — closes the
 * longest-open carry (carry-29; 4 sessions). Establishes the 6th canonical
 * admin pattern.
 *
 * Pure exports for direct unit testing:
 *   - `escapeCsvField(value)` — RFC 4180 strict
 *   - `renderCsv(columns, rows)` — assembles full CSV string with CRLF row
 *     separators + header row + UTF-8 BOM
 *   - `renderJson(rows)` — 2-space indented JSON
 *   - `buildExportFilename(resource, period, format, now)` — canonical
 *     `<resource>-<period>-<YYYY-MM-DD>.<csv|json>` pattern
 *   - `serveExport(opts)` — main entry point; writes audit log + returns
 *     `Response` with `Content-Type` + `Content-Disposition` set
 *
 * Defense-in-depth contract:
 *   - Audit log payload contains FILTERS + ROW COUNT + FORMAT + FILENAME +
 *     REQUEST URL. NEVER contains row contents (rows may carry PII —
 *     contactEmail / chatSession names / agent output text).
 *   - HTTP 413 returned when row count exceeds EXPORT_MAX_ROWS; response
 *     body is structured JSON `{error, totalCount, cap, suggestedNarrowing}`.
 *
 * Route-handler return-type contract (S82 codification):
 *   - Returns the web-standard `Response` (NOT `NextResponse`).
 *     `NextResponse` is for middleware + Server Actions; route handlers
 *     under `app/api/.../route.ts` use the fetch-standard `Response`.
 *
 * Excel-compat contract (S82 codification):
 *   - Prepends UTF-8 BOM (U+FEFF) to CSV output so Excel-on-Windows
 *     auto-detects UTF-8 encoding (without BOM Excel falls back to ANSI
 *     codepage and renders smart quotes / em-dashes / non-ASCII as
 *     mojibake).
 *
 * Cap contract (S82 codification):
 *   - `EXPORT_MAX_ROWS = 10_000` for buffer-mode exports. ~5MB CSV /
 *     ~10MB JSON at typical row width — fits Cloudflare proxy limits +
 *     stays under ~100ms Cloudways TTFB. Streaming-mode pioneered S83+
 *     when a real surface legitimately hits the cap.
 */

import 'server-only';

import { auditLog } from '@/lib/audit-log';

/**
 * The admin actor an export is attributed to in the audit row. Structural
 * (id + email) rather than `FounderUser` so both admin gates satisfy it:
 * founder-only surfaces pass `requireFounder`'s result, and the
 * operator-accessible workflow surfaces pass
 * `requireWorkflowAccess`'s. Only these two fields are ever read.
 */
export interface ExportActor {
  id: number;
  email: string;
}

export const EXPORT_MAX_ROWS = 10_000;

export type ExportFormat = 'csv' | 'json';

/**
 * Column shape for CSV export. `path` extracts a value from a row; `format`
 * is the optional transformer applied to that value before CSV escaping
 * (e.g. Date → ISO string, bigint → string).
 */
export interface ExportColumn<TRow = unknown> {
  /** CSV header cell. */
  header: string;
  /** Extracts the column value from a row. */
  path: (row: TRow) => unknown;
  /** Optional formatter applied before CSV escaping. Defaults to identity. */
  format?: (value: unknown) => string | number | boolean | null | undefined;
}

export interface ServeExportOptions<TRow = unknown> {
  format: ExportFormat;
  /** CSV columns. Required for CSV; ignored for JSON. */
  columns: ExportColumn<TRow>[];
  /** Rows already loaded by the route handler (up to EXPORT_MAX_ROWS+1). */
  rows: TRow[];
  /**
   * Total matched rows (separate COUNT(*) query); when > EXPORT_MAX_ROWS the
   * helper returns HTTP 413 instead of the file body.
   */
  totalCount: number;
  /** Resource slug (kebab-case) — e.g. 'agent-invocations'. */
  resource: string;
  /** Period preset slug for self-documenting filenames — e.g. 'trailing_30d'. */
  period: string;
  /** Admin actor making the request (for audit log actorUserId). */
  founder: ExportActor;
  /** Filters object (logged to audit row — never rows themselves). */
  filters: Record<string, unknown>;
  /** Request URL string (logged to audit row). */
  requestUrl: string;
  /**
   * Suggested filter narrowing surfaced in the 413 response body.
   * Static string per surface; e.g. "Try trailing_30d → current_month".
   */
  suggestedNarrowing: string;
  /** Injectable clock for testability. Defaults to `new Date()`. */
  now?: Date;
}

/**
 * RFC 4180 strict field escape. Quote every field; embedded double-quotes
 * are escaped by doubling. CRLF / commas / newlines / Unicode all flow
 * through unchanged inside the quoted field.
 *
 * Coercion rules:
 *   - null / undefined           → empty string ("")
 *   - Date                       → ISO 8601 string (toISOString)
 *   - bigint                     → string (toString)
 *   - number / boolean / string  → String(value)
 *   - everything else            → JSON.stringify (defensive)
 *
 * Formula neutralisation (S10): a TEXT value starting with `=`, `+`, `-`,
 * `@`, tab or carriage return is prefixed with `'` so a spreadsheet shows it
 * as text instead of evaluating it (`=HYPERLINK(...)`, `@SUM(...)`, DDE).
 * Values that are numbers — real numbers, or numeric strings like "-12.50"
 * — are left alone so negative figures stay numeric.
 */
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;
const NUMERIC_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function neutraliseFormula(text: string): string {
  return FORMULA_TRIGGER.test(text) && !NUMERIC_TEXT.test(text) ? `'${text}` : text;
}

export function escapeCsvField(value: unknown): string {
  let s: string;
  if (value === null || value === undefined) {
    s = '';
  } else if (value instanceof Date) {
    s = value.toISOString();
  } else if (typeof value === 'bigint') {
    s = value.toString();
  } else if (typeof value === 'string') {
    s = neutraliseFormula(value);
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    s = String(value);
  } else {
    try {
      s = JSON.stringify(value);
    } catch {
      s = String(value);
    }
  }

  // RFC 4180: double-quote every field; double embedded quotes.
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Assemble a complete CSV string. Prepends UTF-8 BOM (U+FEFF) so
 * Excel-on-Windows auto-detects UTF-8. CRLF row separators per RFC 4180.
 */
const UTF8_BOM = '﻿';

export function renderCsv<TRow>(columns: ExportColumn<TRow>[], rows: TRow[]): string {
  const headerLine = columns.map((c) => escapeCsvField(c.header)).join(',');
  const dataLines = rows.map((row) =>
    columns
      .map((col) => {
        const raw = col.path(row);
        const formatted = col.format ? col.format(raw) : raw;
        return escapeCsvField(formatted);
      })
      .join(',')
  );
  return `${UTF8_BOM}${[headerLine, ...dataLines].join('\r\n')}`;
}

/**
 * Assemble a JSON file body. 2-space indented for human-readability (this
 * is a file format, NOT an API surface). Array-of-objects shape — matches
 * `jq` / BigQuery batch-load expectations.
 */
export function renderJson<TRow>(rows: TRow[]): string {
  return JSON.stringify(rows, jsonReplacer, 2);
}

/**
 * JSON replacer: bigint → string, Date → ISO. JSON.stringify natively
 * handles Date via toJSON (which is toISOString) BUT throws on bigint.
 */
function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  return value;
}

/**
 * Canonical filename: `<resource>-<period>-<YYYY-MM-DD>.<csv|json>`.
 * The YYYY-MM-DD stamps the export moment (NOT the period boundary) so
 * subsequent re-exports of the same period get unique filenames.
 *
 * Examples:
 *   agent-invocations-trailing_30d-2026-05-15.csv
 *   margin-reports-current_month-2026-05-15.json
 */
export function buildExportFilename(
  resource: string,
  period: string,
  format: ExportFormat,
  now: Date
): string {
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  return `${resource}-${period}-${yyyy}-${mm}-${dd}.${format}`;
}

/**
 * Main entry point. Writes audit log row BEFORE returning the Response —
 * the audit row exists even if the user cancels the download mid-stream.
 *
 * Returns:
 *   - HTTP 413 with JSON body when totalCount > EXPORT_MAX_ROWS
 *   - HTTP 200 with CSV / JSON body otherwise
 */
export async function serveExport<TRow>(opts: ServeExportOptions<TRow>): Promise<Response> {
  const now = opts.now ?? new Date();
  const filename = buildExportFilename(opts.resource, opts.period, opts.format, now);

  // Audit BEFORE returning — even cancelled downloads leave a trail.
  await auditLog({
    actionType: `admin.${opts.resource.replace(/-/g, '_')}.export`,
    actorUserId: opts.founder.id,
    targetType: opts.resource.replace(/-/g, '_'),
    payload: {
      format: opts.format,
      filename,
      rowCount: Math.min(opts.totalCount, EXPORT_MAX_ROWS),
      totalCount: opts.totalCount,
      overCap: opts.totalCount > EXPORT_MAX_ROWS,
      filters: opts.filters,
      requestUrl: opts.requestUrl,
    },
    auditReason: `Admin (${opts.founder.email}) exported ${opts.resource} as ${opts.format} (${opts.totalCount} matched rows)`,
  });

  if (opts.totalCount > EXPORT_MAX_ROWS) {
    return new Response(
      JSON.stringify(
        {
          error: 'export_row_cap_exceeded',
          totalCount: opts.totalCount,
          cap: EXPORT_MAX_ROWS,
          suggestedNarrowing: opts.suggestedNarrowing,
        },
        null,
        2
      ),
      {
        status: 413,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    );
  }

  const body = opts.format === 'csv' ? renderCsv(opts.columns, opts.rows) : renderJson(opts.rows);
  const contentType =
    opts.format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8';

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}

/**
 * Parse `?format=csv|json` from a URL with defensive fallback to CSV
 * (the canonical ops format).
 */
export function parseExportFormat(raw: string | null | undefined): ExportFormat {
  return raw === 'json' ? 'json' : 'csv';
}
