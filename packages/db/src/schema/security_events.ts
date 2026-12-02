/**
 * packages/db/src/schema/security_events.ts
 *
 * Append-only ledger for security-relevant events. Drafted at P0-17;
 * lands in 0000_baseline migration at P0-25.
 *
 * Event taxonomy (`event_type`):
 *   - 'auth.signin_failure'         — OAuth callback rejected / provider error
 *   - 'auth.signout'                — explicit sign-out
 *   - 'auth.session_expired'        — token rejected past expiry
 *   - 'mcp.key_issued'              — new mcp_api_keys row created
 *   - 'mcp.key_revoked'             — revocation
 *   - 'admin.scoped_query_bypass'   — adminScopedQuery() invoked w/ audit_reason
 *   - 'admin.feature_flag_override' — feature flag manually toggled
 *   - 'rate_limit.breach'           — middleware-side throttle hit
 *   - 'tenant_isolation.violation'  — caught attempt to read across clients
 *
 * `severity` drives alert routing — 'high' and 'critical' email immediately
 * via `apps/web/lib/security-alerts.ts`; 'low'/'medium' batch into the
 * weekly digest (Phase 2).
 */

import {
  mysqlTable,
  bigint,
  varchar,
  mysqlEnum,
  json,
  datetime,
  index,
} from 'drizzle-orm/mysql-core';

export const securityEventSeverity = ['low', 'medium', 'high', 'critical'] as const;
export type SecurityEventSeverity = (typeof securityEventSeverity)[number];

/**
 * @TenantScoped admin-context
 */
export const securityEvents = mysqlTable(
  'security_events',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).primaryKey().autoincrement(),

    eventType: varchar('event_type', { length: 100 }).notNull(),
    severity: mysqlEnum('severity', securityEventSeverity).notNull(),

    // Nullable: many events fire pre-auth (failed sign-in, rate-limit on
    // unauthenticated routes). FK helper added at P0-25 when users table lands.
    actorUserId: bigint('actor_user_id', { mode: 'number', unsigned: true }),

    // IPv6-safe (max 45 chars). May be null when source is internal (cron, queue worker).
    sourceIp: varchar('source_ip', { length: 45 }),

    // Free-form structured context. Schema convention TBD per event_type at P0-22.
    payloadJson: json('payload_json').notNull(),

    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull().default(new Date(0)),

    // Set by the alerting pipeline once the email/SMS for high/critical events
    // has been dispatched. Null = not yet alerted (or not eligible).
    alertedAt: datetime('alerted_at', { mode: 'date', fsp: 3 }),
  },
  (t) => ({
    eventTypeCreatedIdx: index('security_events_event_type_created_idx').on(
      t.eventType,
      t.createdAt
    ),
    severityCreatedIdx: index('security_events_severity_created_idx').on(t.severity, t.createdAt),
    actorIdx: index('security_events_actor_idx').on(t.actorUserId),
  })
);

export type SecurityEvent = typeof securityEvents.$inferSelect;
export type NewSecurityEvent = typeof securityEvents.$inferInsert;
