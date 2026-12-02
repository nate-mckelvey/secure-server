/**
 * packages/shared/src/audit-log-redaction-rules.ts
 *
 * S144 Path BU — Canonical PII-redaction rules registry for the audit_log
 * table. Source of truth for what gets redacted (per action_type) when a row
 * crosses the 30-day PII-redaction window enforced by the
 * `daily-audit-log-redaction` cron handler.
 *
 * Schema contract: `audit_log.redacted_at IS NOT NULL` means the row has
 * passed through the redaction pipeline. The contract is documented at
 * `packages/db/src/schema/audit_log.ts:34-37` and has existed (as a
 * forward-looking promise) since P0-22. S144 closes the gap.
 *
 * Two-layer redaction:
 *   1. `payload_json` — per-action_type rule lists the PII keys to scrub.
 *      The sentinel `'*'` means "redact the entire payload" (e.g. for
 *      `admin.pii_access` rows that have nested unstructured PII).
 *   2. `audit_reason` (text column) — boolean keep/replace decision per
 *      action_type. Admin Server Actions canonically embed
 *      `Admin (${founder.email}) ...` in the reason narrative, so admin.*
 *      rows replace; cron.* / orchestrator.* / auth.* rows keep (the
 *      narrative carries no PII for them).
 *
 * Forward-looking enforcement:
 *   At S144 prod-baseline, NO action_type currently in audit_log carries
 *   PII inside payload_json (confirmed via prod recon: 16 distinct
 *   action_types — admin.seed, auth.signin_success, auth.signout,
 *   cron.*.completed across 7 crons, orchestrator.cleanup_tokens.*,
 *   admin.scheduler-cron.trigger-now.ok). The registry's primary value
 *   is forward-looking enforcement: future writers adding a NEW
 *   action_type prefix with PII trigger a `rule_missing` warning audit
 *   row at the next cron tick, forcing the registry update at PR-review
 *   time.
 *
 * Matching:
 *   Longest-prefix wins (so `admin.client_data_export` overrides
 *   `admin.*` if both exist). Action_type strings are dot-segmented;
 *   matching is exact-prefix-up-to-dot.
 *
 * Pure module — NO server-only / NO DB / NO logger. Consumed by:
 *   - packages/scheduler-jobs/src/handlers/daily-audit-log-redaction.ts
 *     (the cron handler — production write path)
 *   - apps/web/lib/admin/load-audit-log-overview.ts (DISPLAY ONLY — the
 *     admin /admin/audit-log surface uses the rules to render badges +
 *     filter affordances; never to mutate)
 */

/**
 * Sentinel marker for "redact the entire payload to `{redacted: true}`".
 * Used when a payload's PII shape is unstructured / unbounded (e.g.
 * `admin.pii_access` — the writer can put anything inside payload_json).
 */
export const REDACT_PAYLOAD_SENTINEL = '*';

/**
 * Marker substituted into redacted string fields. Includes the key name
 * for forensic value at the structural level (you still know a row HAD
 * an email; you just can't see which email).
 *
 * Format: `<redacted:KEY>` — pinned literal; do NOT change without a
 * migration of historical redacted rows.
 */
export function buildRedactedKeyMarker(key: string): string {
  return `<redacted:${key}>`;
}

/**
 * Generic marker substituted into audit_reason when the rule says
 * `replaceAuditReason: true`. Pinned literal.
 */
export const REDACTED_AUDIT_REASON_MARKER = '<redacted: PII removed at 30-day window>';

/**
 * Per-action_type redaction rule.
 */
export interface AuditLogRedactionRule {
  /**
   * action_type prefix this rule applies to. Matched as exact-prefix-up-to-
   * dot. Examples:
   *   'auth.signin_success'   → only this exact action_type
   *   'admin'                 → every admin.* action_type
   *   'orchestrator'          → every orchestrator.* action_type
   *
   * Longest-match-wins resolution.
   */
  prefix: string;
  /**
   * Keys in payload_json whose values get replaced with
   * `<redacted:KEY>`. Special:
   *   - `'*'` (sentinel) — redact the whole payload to `{redacted: true}`
   *   - `[]` (empty array) — payload is PII-free; no payload mutation
   */
  piiKeysInPayload: readonly string[];
  /**
   * When `true`, audit_reason gets replaced with
   * REDACTED_AUDIT_REASON_MARKER. When `false`, audit_reason is left
   * intact.
   */
  replaceAuditReason: boolean;
  /**
   * One-line rationale shown in the admin /admin/audit-log surface's
   * rule-inspector + the runbook. Optional but strongly encouraged.
   */
  rationale: string;
}

/**
 * Canonical registry — ordered longest-prefix-first so the resolver can
 * pick the first match without a separate sort step. Modifying this list
 * requires a parallel update to the schema docstring at
 * `packages/db/src/schema/audit_log.ts` when a NEW action_type prefix
 * gets a PII shape.
 *
 * Adding a NEW action_type:
 *   1. Decide if the writer's payload_json carries PII. If yes, list the
 *      PII keys. If the shape is unstructured, use the sentinel.
 *   2. Decide if audit_reason carries PII. Admin Server Actions canonically
 *      embed `${founder.email}` → replaceAuditReason = true. Cron handlers
 *      / orchestrators / auth events do NOT embed PII → false.
 *   3. Add the rule below in longest-prefix-first position.
 *   4. Land in the same PR as the writer code change.
 */
export const AUDIT_LOG_REDACTION_RULES: readonly AuditLogRedactionRule[] = [
  // ---------------------------------------------------------------------------
  // Documented future PII-bearing action_types (schema docstring P0-22)
  // ---------------------------------------------------------------------------
  {
    prefix: 'admin.pii_access',
    piiKeysInPayload: [REDACT_PAYLOAD_SENTINEL],
    replaceAuditReason: true,
    rationale:
      'Direct read of PII columns post-redaction window — payload may carry any PII shape; sentinel redacts whole payload.',
  },
  {
    prefix: 'admin.user_impersonation',
    piiKeysInPayload: ['email', 'name', 'targetEmail', 'targetName'],
    replaceAuditReason: true,
    rationale:
      'Admin assumed another user session — payload carries impersonated user email + name.',
  },
  {
    prefix: 'admin.client_data_export',
    piiKeysInPayload: ['contactEmail', 'contactName', 'clientName'],
    replaceAuditReason: true,
    rationale: 'Bulk data export across tenants — payload may carry client contact PII.',
  },
  // ---------------------------------------------------------------------------
  // Admin Server Actions (S80/S87/S88/S132/S135/S143 lineage)
  //
  // All admin.* rows canonically embed `Admin (${founder.email})` in the
  // audit_reason narrative. The S80 defense-in-depth payload contract
  // discipline keeps PII out of payload_json — most admin.* prefixes thus
  // get `piiKeysInPayload: []` + `replaceAuditReason: true`.
  // ---------------------------------------------------------------------------
  {
    prefix: 'admin.pending_action_approve',
    piiKeysInPayload: [],
    replaceAuditReason: true,
    rationale:
      'Two-person approval queue — payload carries only IDs + counts; audit_reason carries founder email.',
  },
  {
    prefix: 'admin.pending_action_reject',
    piiKeysInPayload: [],
    replaceAuditReason: true,
    rationale:
      'Two-person approval queue (reject path) — payload carries only IDs + counts; audit_reason carries founder email.',
  },
  {
    prefix: 'admin.secret_rotated',
    piiKeysInPayload: [],
    replaceAuditReason: true,
    rationale:
      'Secret rotation — payload carries secret-id metadata only; audit_reason carries founder email.',
  },
  {
    prefix: 'admin.feature_flag_override',
    piiKeysInPayload: [],
    replaceAuditReason: true,
    rationale:
      'Feature flag manually toggled — payload carries flag-id + value; audit_reason carries founder email.',
  },
  {
    prefix: 'admin.seed',
    piiKeysInPayload: [],
    replaceAuditReason: false,
    rationale:
      'Deploy-time seed write — payload carries gitSha + module counts; system-fired (no founder; no PII).',
  },
  {
    prefix: 'admin.scoped_query_bypass',
    piiKeysInPayload: [],
    replaceAuditReason: true,
    rationale:
      'adminScopedQuery wrapper bypass — payload carries operation slug; audit_reason carries founder context.',
  },
  // Catch-all for any admin.* prefix not covered above. Includes
  // admin.blog-archive.*, admin.scheduler-cron.*, admin.<resource>.*
  // mutation surfaces. The S80 discipline keeps payload PII-free; the
  // audit_reason narrative canonically embeds founder.email.
  {
    prefix: 'admin',
    piiKeysInPayload: [],
    replaceAuditReason: true,
    rationale:
      'Default for admin.* surfaces — payload is PII-free per S80 discipline; audit_reason canonically embeds founder.email.',
  },
  // ---------------------------------------------------------------------------
  // Auth events
  // ---------------------------------------------------------------------------
  {
    prefix: 'auth.signin_success',
    piiKeysInPayload: [],
    replaceAuditReason: false,
    rationale:
      'Sign-in success — payload carries provider + strategy + isNewUser; actor_user_id column is the identity link (column-level, not payload).',
  },
  {
    prefix: 'auth.signout',
    piiKeysInPayload: [],
    replaceAuditReason: false,
    rationale: 'Explicit sign-out — payload carries strategy only; no PII.',
  },
  {
    prefix: 'auth',
    piiKeysInPayload: [],
    replaceAuditReason: false,
    rationale:
      'Default for auth.* events — payload is PII-free; audit_reason is null or carries no PII.',
  },
  // ---------------------------------------------------------------------------
  // Cron + orchestrator (system writers; no PII per S88 discipline)
  // ---------------------------------------------------------------------------
  {
    prefix: 'cron',
    piiKeysInPayload: [],
    replaceAuditReason: false,
    rationale:
      'Scheduler cron tick rows — payload carries metrics + idempotency keys; audit_reason carries cron metadata only.',
  },
  {
    prefix: 'orchestrator',
    piiKeysInPayload: [],
    replaceAuditReason: false,
    rationale:
      'BullMQ orchestrator-effect rows — payload carries effect counters per S88; audit_reason carries effect metadata only.',
  },
  // ---------------------------------------------------------------------------
  // DevJock transport-layer events (R2 spend ceilings: devjock.ceiling_
  // exceeded / devjock.ceiling_soft_warn). Payload carries agent slugs,
  // dollar figures, and session ids only — never message content or PII.
  // ---------------------------------------------------------------------------
  {
    prefix: 'devjock',
    piiKeysInPayload: [],
    replaceAuditReason: false,
    rationale:
      'DevJock transport events (spend-ceiling enforcement) — payload carries agent slug + cost/cap figures + ids per S88; audit_reason carries no PII.',
  },
  // ---------------------------------------------------------------------------
  // Self-service usage exports (R1 /api/usage/export). Payload carries
  // format/filename/row counters only — row contents never enter the audit
  // payload (S82 export canon).
  // ---------------------------------------------------------------------------
  {
    prefix: 'usage',
    piiKeysInPayload: [],
    replaceAuditReason: false,
    rationale:
      'User self-service usage-receipt exports — payload carries format + filename + row counters per S82 export canon; audit_reason names the actor by email (their own action on their own data).',
  },
  // ---------------------------------------------------------------------------
  // Customer-class action_types (S151 codification — extends the registry
  // beyond admin.* / auth.* / cron.* / orchestrator.* to cover surfaces
  // where the actor is the customer themselves rather than a founder /
  // signed-in user / system writer).
  //
  // First members: customer.referral.code_claimed.ok (S151 /refer/[code]
  // claim flow). Per S88 + S151 PUBLIC-RESPONSE-PAGE discipline, customer-
  // class writers MUST keep PII out of payload_json (truncated IP at
  // column level rather than payload key; the row-level identity link is
  // the target_id FK). audit_reason carries no PII either.
  // ---------------------------------------------------------------------------
  {
    // HISTORICAL — the submit_client_note MCP tool that wrote these rows was
    // removed (code-review R3). Kept so any existing rows still have their
    // free-text `note` scrubbed at the 30-day window; delete once no
    // customer.note_submitted row is younger than 30 days.
    prefix: 'customer.note_submitted',
    piiKeysInPayload: ['note'],
    replaceAuditReason: false,
    rationale:
      'User-authored note content lives in payload.note by design (admin-reviewed at /admin/audit-log); scrubbed at the 30-day window. audit_reason carries ids only.',
  },
  {
    prefix: 'customer',
    piiKeysInPayload: [],
    replaceAuditReason: false,
    rationale:
      'Customer-side public-surface writers — payload carries IDs + counters only per S88; audit_reason carries no PII (the actor has no signed-in user identity to embed).',
  },
  // ---------------------------------------------------------------------------
  // User-class action_types (e.g. user.testimonial.submitted from S149).
  // Same shape as customer-class writers; the distinction is purely
  // historical (user.* predates the S151 customer.* convention).
  // ---------------------------------------------------------------------------
  {
    prefix: 'user',
    piiKeysInPayload: [],
    replaceAuditReason: false,
    rationale:
      'User-side public-surface writers (e.g. user.testimonial.submitted from S149) — payload carries IDs + counters only per S88; audit_reason carries no PII.',
  },
];

/**
 * Sorted-by-prefix-length descending so longest-match-wins resolution
 * works by linear scan. Computed once at module load (frozen array).
 */
const SORTED_RULES = [...AUDIT_LOG_REDACTION_RULES].sort(
  (a, b) => b.prefix.length - a.prefix.length
);

/**
 * Look up the redaction rule for the given action_type. Returns `null`
 * when NO rule matches — signaling the writer added a new action_type
 * prefix without updating the registry. The cron handler emits a
 * one-time `cron.daily_audit_log_redaction.rule_missing` warning audit
 * row when this fires (forces PR-review attention to update the
 * registry; does NOT block redaction of OTHER rows in the same tick).
 *
 * Matching: prefix match up to dot boundary OR exact equality. Examples:
 *   'admin.client_data_export'                 → admin.client_data_export rule
 *   'admin.scheduler-cron.trigger-now.ok'      → admin rule (catch-all)
 *   'cron.legacy_blog_archive_refresh.dormant' → cron rule
 *   'orchestrator.cleanup_tokens.completed'    → orchestrator rule
 *   'totally_new_prefix.something'             → null (rule_missing)
 */
export function findRedactionRule(actionType: string): AuditLogRedactionRule | null {
  for (const rule of SORTED_RULES) {
    if (matchesPrefix(actionType, rule.prefix)) return rule;
  }
  return null;
}

function matchesPrefix(actionType: string, prefix: string): boolean {
  if (actionType === prefix) return true;
  if (actionType.startsWith(`${prefix}.`)) return true;
  return false;
}

export interface RedactPayloadResult {
  /**
   * Redacted payload (object form — caller is responsible for
   * serializing if storing as a string column; audit_log.payload_json is
   * `json` so the object goes through Drizzle directly).
   */
  redacted: unknown;
  /**
   * `true` when at least one key was actually mutated (or the whole-
   * payload sentinel fired). `false` when the rule's piiKeysInPayload is
   * empty OR none of the listed keys were present in the input. Drives
   * the per-row redacted-keys-count metric in the completion audit row.
   */
  anyKeysRedacted: boolean;
}

/**
 * Apply a redaction rule to a payload_json value. Pure function; no side
 * effects. Idempotent: re-running on already-redacted output produces
 * the same output without further mutation (the marker strings are
 * literal and don't match the original key shapes).
 *
 * Sentinel '*' in piiKeysInPayload triggers the full-payload redaction:
 *   {redacted: true, originalKeys: <count of top-level keys before>}
 * The `originalKeys` count provides minimal forensic value (you know
 * the payload was non-trivial) without leaking any actual key names.
 *
 * NULL / undefined / non-object payloads pass through unchanged with
 * anyKeysRedacted=false.
 */
export function redactPayloadJson(
  payload: unknown,
  rule: AuditLogRedactionRule
): RedactPayloadResult {
  if (rule.piiKeysInPayload.length === 0) {
    return { redacted: payload, anyKeysRedacted: false };
  }

  if (payload === null || payload === undefined) {
    return { redacted: payload, anyKeysRedacted: false };
  }

  // Full-payload sentinel — '*' in any position triggers whole-payload
  // redaction. We don't require it to be the ONLY entry (defensive).
  if (rule.piiKeysInPayload.includes(REDACT_PAYLOAD_SENTINEL)) {
    const originalKeys = countTopLevelKeys(payload);
    return {
      redacted: { redacted: true, originalKeys },
      anyKeysRedacted: true,
    };
  }

  if (typeof payload !== 'object' || Array.isArray(payload)) {
    // Non-object payload doesn't have keys to redact selectively.
    return { redacted: payload, anyKeysRedacted: false };
  }

  const source = payload as Record<string, unknown>;
  const out: Record<string, unknown> = { ...source };
  let anyKeysRedacted = false;
  for (const key of rule.piiKeysInPayload) {
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      const existing = out[key];
      if (existing === null || existing === undefined) continue;
      out[key] = buildRedactedKeyMarker(key);
      anyKeysRedacted = true;
    }
  }
  return { redacted: out, anyKeysRedacted };
}

function countTopLevelKeys(payload: unknown): number {
  if (payload === null || payload === undefined) return 0;
  if (typeof payload !== 'object' || Array.isArray(payload)) return 0;
  return Object.keys(payload as Record<string, unknown>).length;
}

/**
 * Apply a redaction rule to the audit_reason text. Returns the redacted
 * string OR the original when the rule says keep.
 */
export function redactAuditReason(
  auditReason: string | null,
  rule: AuditLogRedactionRule
): { redacted: string | null; replaced: boolean } {
  if (!rule.replaceAuditReason) {
    return { redacted: auditReason, replaced: false };
  }
  if (auditReason === null) {
    return { redacted: null, replaced: false };
  }
  return { redacted: REDACTED_AUDIT_REASON_MARKER, replaced: true };
}
