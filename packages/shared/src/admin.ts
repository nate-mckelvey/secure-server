/**
 * packages/shared/src/admin.ts
 *
 * Admin-context query bypass. Required for any read across multiple
 * tenants — every call writes to admin_audit_log so admin access is
 * reviewable.
 *
 * Use sparingly. The default path is tenant-scoped queries; admin bypass
 * is for: monthly margin reports, security audits, customer-support
 * lookups, schema-migration scripts.
 *
 * The monthly admin-access review (§17 security baseline) reads
 * admin_audit_log and flags unusual patterns.
 */

import { logger } from './logger';

export interface AdminContextOptions {
  /** Why the bypass is needed. Required, free-form, reviewed monthly. */
  reason: string;
  /** Optional: link the access to a specific tenant for review. */
  tenant_id?: number;
}

/**
 * Wrap a query function with admin-context audit logging.
 *
 * @example
 *   const allOrders = await adminScopedQuery(
 *     { reason: 'monthly-margin-report', tenant_id: undefined },
 *     () => db.select().from(serviceOrders),
 *   );
 *
 * Phase 0 stub: logs the access via the structured logger. Phase 1 wires
 * the admin_audit_log table insert (P0-22).
 */
export async function adminScopedQuery<T>(
  reasonOrOptions: string | AdminContextOptions,
  query: () => Promise<T>
): Promise<T> {
  const options: AdminContextOptions =
    typeof reasonOrOptions === 'string' ? { reason: reasonOrOptions } : reasonOrOptions;

  if (!options.reason || options.reason.trim().length < 4) {
    throw new Error(
      'adminScopedQuery: reason is required and must be at least 4 chars. ' +
        'This is a security control — the reason is logged to admin_audit_log ' +
        'and reviewed monthly. Examples: "monthly-margin-report", ' +
        '"customer-support-lookup-ticket-123", "schema-migration-0004".'
    );
  }

  const startedAt = Date.now();
  logger.info('admin.scoped_query.start', {
    reason: options.reason,
    tenant_id: options.tenant_id,
  });

  try {
    const result = await query();
    logger.info('admin.scoped_query.ok', {
      reason: options.reason,
      tenant_id: options.tenant_id,
      durationMs: Date.now() - startedAt,
    });
    // TODO P0-22: insert admin_audit_log row here
    return result;
  } catch (err) {
    logger.error('admin.scoped_query.error', {
      reason: options.reason,
      tenant_id: options.tenant_id,
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
