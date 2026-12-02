/**
 * Admin surface registry.
 *
 * Static inventory of every top-level /admin/<resource> page. Drives the
 * /admin index landing. Entries are grouped by AdminSurfaceCategory.
 *
 * Adding a new admin subdir: append one entry here (the registry test
 * asserts entry-count >= top-level subdir count).
 *
 * Renaming / removing a subdir: update the matching entry in lockstep.
 */

export type AdminSurfaceCategory =
  | 'customers'
  | 'workflows'
  | 'observability'
  | 'operations'
  | 'settings';

/*
 * Who sees which tile is NOT decided here: lib/access-model.ts tags each
 * workflow with its departments and lists the data-stream surfaces;
 * every other surface is founder-only. admin-surfaces.test.ts keeps the two lists
 * in step.
 */

export interface AdminSurfaceCategoryMeta {
  readonly key: AdminSurfaceCategory;
  readonly label: string;
  readonly description: string;
}

/**
 * Display order for categories on the /admin index page.
 */
export const ADMIN_SURFACE_CATEGORIES: readonly AdminSurfaceCategoryMeta[] = [
  {
    key: 'customers',
    label: 'Company & integrations',
    description: "The company's account record and its integration connections.",
  },
  {
    key: 'workflows',
    label: 'Workflows',
    description:
      'Day-to-day business workflows. Members see the ones tagged with their department; admins and builders see all of them.',
  },
  {
    key: 'observability',
    label: 'Observability',
    description:
      'System health and rate limits, audit log, background-job queues, agent invocations, and chat transcripts.',
  },
  {
    key: 'operations',
    label: 'Operations',
    description: 'Trigger crons and run admin retriggers.',
  },
  {
    key: 'settings',
    label: 'Settings & security',
    description: 'Users, departments, security events, and builder MCP keys.',
  },
];

export interface AdminSurface {
  readonly href: string;
  readonly label: string;
  readonly description: string;
  readonly category: AdminSurfaceCategory;
}

/**
 * One entry per top-level subdir of apps/web/app/admin/. Order within a
 * category drives display order. Keep descriptions terse (one line; the
 * tile is a navigation cue, not the docs).
 */
export const ADMIN_SURFACES: readonly AdminSurface[] = [
  // Clients & integrations
  {
    href: '/admin/company-account',
    label: 'Company account',
    description: "The company's account record — name, status and contacts (read-only).",
    category: 'customers',
  },
  {
    href: '/admin/connections',
    label: 'Connections',
    description: 'Integration credentials — encrypted vault + connection status.',
    category: 'customers',
  },

  // Operations (approvals sits first — it is the queue humans must service)
  {
    href: '/admin/approvals',
    label: 'Approvals',
    description: 'Two-person approval queue — held actions await a reasoned human decision.',
    category: 'operations',
  },
  {
    href: '/admin/workflow-feedback',
    label: 'Workflow feedback',
    description:
      'Ratings, comments and suggestions from every workflow page — the one review queue owners triage.',
    category: 'operations',
  },

  // Workflows (department-scoped; gates requireWorkflowAccess)
  {
    href: '/admin/invoice-check',
    label: 'Invoice total check',
    description:
      'Example workflow — paste line items and the printed total; see whether they agree. Copy it to build your own.',
    category: 'workflows',
  },

  // Observability
  {
    href: '/admin/production-health',
    label: 'Production health',
    description: 'Live health of MySQL and Redis, plus the rate-limit counters.',
    category: 'observability',
  },
  {
    href: '/admin/audit-log',
    label: 'Audit log',
    description: 'Forever-historical browse of every audit_log row.',
    category: 'observability',
  },
  {
    href: '/admin/agent-invocations',
    label: 'Agent invocations',
    description: 'Per-agent invocation history, cost, latency, and outcomes.',
    category: 'observability',
  },
  {
    href: '/admin/queues',
    label: 'Queues',
    description: 'Background-job queues — live depth, retry / pause, and dead-letter history.',
    category: 'observability',
  },
  {
    href: '/admin/chat-sessions',
    label: 'Chat sessions',
    description: 'Per-user chat session history + agent transcripts.',
    category: 'observability',
  },

  // Operations
  {
    href: '/admin/scheduler-crons',
    label: 'Scheduler crons',
    description: 'Per-cron schedule + last-run + trigger-now (blast-radius-gated).',
    category: 'operations',
  },

  // Settings & security
  {
    href: '/admin/users',
    label: 'Users',
    description: 'User roster, role assignment, force-reauth, 2FA state, soft-delete.',
    category: 'settings',
  },
  {
    href: '/admin/user-types',
    label: 'User types',
    description:
      'Departments (Operations, Accounting, Sales, Compliance, …) — scope which workflows a member sees, and route their chat orchestrator.',
    category: 'settings',
  },
  {
    href: '/admin/security-events',
    label: 'Security events',
    description: 'Sign-in failures, lockouts, 2FA changes and rate-limit breaches.',
    category: 'settings',
  },
  {
    href: '/admin/builder-keys',
    label: 'Builder MCP keys',
    description:
      'Personal keys for builders working on the server over MCP — issue, revoke, last used.',
    category: 'settings',
  },
];
