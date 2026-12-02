/**
 * apps/web/lib/admin/_lib/admin-export-route.ts
 *
 * `createAdminExportRoute()` — the shape every /api/admin/.../export route
 * shares, so a route only says what is specific to it:
 *
 *   export const GET = createAdminExportRoute({
 *     authorize: () => requireWorkflowAccess('/admin/invoice-check'),
 *     resource: 'invoice-check',
 *     suggestedNarrowing: 'Export one run at a time.',
 *     plan: async ({ url, params }) => {
 *       …
 *       if (!run) return exportError(404, 'run_not_found');
 *       return exportPlan({ columns, rows, period: `run-${runId}`, filters: { runId } });
 *     },
 *   });
 *
 * The wrapper runs the gate first (its redirect / notFound wins), parses
 * `?format=csv|json`, hands the plan the URL and a first-value search-param
 * record, caps the rows at EXPORT_MAX_ROWS, and serves through serveExport
 * (audit row before the body, 413 over the cap, BOM + RFC 4180 + the S10
 * formula neutralisation for CSV).
 */

import 'server-only';

import {
  EXPORT_MAX_ROWS,
  parseExportFormat,
  serveExport,
  type ExportActor,
  type ExportColumn,
  type ExportFormat,
} from './serve-export';

export interface ExportPlan<TRow> {
  columns: ExportColumn<TRow>[];
  rows: TRow[];
  /** Total matched rows when the loader counted separately; defaults to rows.length. */
  totalCount?: number;
  /** Filename period slug, e.g. 'trailing_30d' or 'run-42'. */
  period: string;
  /** Logged on the audit row (never row contents). */
  filters: Record<string, unknown>;
  /** Overrides the route's resource for multi-section exports. */
  resource?: string;
}

type AnyExportPlan = ExportPlan<unknown>;

/** Type-checks columns against rows at the definition site. */
export function exportPlan<TRow>(plan: ExportPlan<TRow>): AnyExportPlan {
  return plan as unknown as AnyExportPlan;
}

/** A JSON error response for a request the export cannot serve. */
export function exportError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/** First value per search-param key, as the pages' parseSearchParams expect. */
export function firstValueSearchParams(url: URL): Record<string, string> {
  const params: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    if (params[key] === undefined) params[key] = value;
  });
  return params;
}

export interface AdminExportRouteSpec {
  /** The surface's own gate; redirects or 404s exactly like its page. */
  authorize: () => Promise<ExportActor>;
  resource: string;
  suggestedNarrowing: string;
  plan: (ctx: {
    url: URL;
    params: Record<string, string>;
    format: ExportFormat;
    actor: ExportActor;
  }) => Promise<AnyExportPlan | Response>;
}

export function createAdminExportRoute(
  spec: AdminExportRouteSpec
): (request: Request) => Promise<Response> {
  return async (request) => {
    const actor = await spec.authorize();
    const url = new URL(request.url);
    const format = parseExportFormat(url.searchParams.get('format'));

    const plan = await spec.plan({ url, params: firstValueSearchParams(url), format, actor });
    if (plan instanceof Response) return plan;

    return serveExport({
      format,
      columns: plan.columns,
      rows: plan.rows.slice(0, EXPORT_MAX_ROWS),
      totalCount: plan.totalCount ?? plan.rows.length,
      resource: plan.resource ?? spec.resource,
      period: plan.period,
      founder: actor,
      filters: plan.filters,
      requestUrl: request.url,
      suggestedNarrowing: spec.suggestedNarrowing,
    });
  };
}
