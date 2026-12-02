/**
 * apps/web/lib/mcp/manifest.ts
 *
 * SINGLE SOURCE OF TRUTH for the portal's MCP tool surface (the `tools/list`
 * response served at /api/mcp). Pure data — NO server-only imports — so it can
 * be imported by the route, by tests, and by the standalone manifest dumper
 * (`scripts/dump-mcp-manifest.mts`) that feeds the DevJock tool-sync.
 *
 * Adding a new integration API = add its tool spec(s) here + a handler in
 * `lib/mcp/handlers/*` + a `dispatch.ts` case. Then re-run the DevJock sync
 * (`scripts/devjock/sync-mcp-tools.mjs`) to register/attach it. That is the
 * "update with each new API" operation.
 */

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
  };
}

const CHAT_SESSION_ARG = {
  chat_session_id: {
    type: ['integer', 'null'],
    description:
      'Optional chat_sessions.id for per-session rate-limit accounting. If you know it from context, pass it; otherwise omit or pass null.',
  },
} as const;

const AGENT_ARG = {
  agent_template_id: {
    type: 'integer',
    description: 'Optional agent_template_id of the calling agent. Defaults when omitted.',
  },
} as const;

export const MCP_TOOL_SPECS: McpToolSpec[] = [
  {
    name: 'web_fetch',
    description:
      "Fetch an HTTPS URL and return its readable text content. Use this to read a company's website or public page when grounding an answer in what it actually says. Follows up to 3 redirects, blocks private/internal IPs, requires HTTPS, returns paragraph-preserving plain text (max ~200 KB). Returns JSON with `status`, `url_final`, `title`, `text`, `error_detail`. On any failure `text` is null and `error_detail` explains why — surface the reason rather than retrying.",
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description:
            'Fully-qualified HTTPS URL to fetch. Must be https://, not an IP literal, not a private/internal host.',
        },
        ...CHAT_SESSION_ARG,
        ...AGENT_ARG,
      },
      required: ['url'],
    },
  },

  // ---- [CLIENT] Integration tools -------------------------------------------
  // Add the client's integration tool specs here (one spec per tool), with a
  // handler in `lib/mcp/handlers/*` and a `dispatch.ts` case. Credential-backed
  // handlers read the client_connections vault and MUST fail closed: return a
  // structured `status:"not_connected"` / `"auth_failed"` result when the
  // credential is absent or rejected — never a fabricated payload.

  // ---- Day-one portal tools (R5) --------------------------------------------
  // Identity model: the portal prepends `[portal-context] chat_capability=…`
  // to every user message it forwards to the orchestrator — a short-lived
  // HMAC capability for that turn's session and signed-in owner
  // (lib/mcp/turn-capability.ts). These tools REQUIRE it (visible in the
  // agent-facing schema — the tool-sync only hides optional plumbing args).
  // A missing / forged / expired capability returns a structured error —
  // never another user's data.
  {
    name: 'get_my_usage',
    description:
      'Answer "what has AI cost this month" for the signed-in user, from the REAL billing ledger (the same figures as their /usage receipts page). Returns JSON with `status`, `current_month` + `prior_month` + `all_time` totals ({cost_usd, runs, input_tokens, output_tokens}), `monthly_budget_usd` (null when the portal has no budget configured), and `month_label`s. Pass the chat_capability from the [portal-context] line of the current user message.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_capability: {
          type: 'string',
          description:
            'The chat_capability token from the [portal-context] line of the CURRENT user message. Copy it exactly; it expires.',
        },
        ...AGENT_ARG,
      },
      required: ['chat_capability'],
    },
  },
  {
    name: 'get_my_requests',
    description:
      "List the signed-in user's held/decided action requests from the portal's two-person approval queue (pending_actions) — e.g. revisions previously proposed via propose_revision — newest first, with status (pending/approved/rejected/cancelled/executed), decision reason, and timestamps. Returns JSON with `status` and `requests[]`. This is the chassis equivalent of a service-orders lookup: what has been requested, and where it stands.",
    inputSchema: {
      type: 'object',
      properties: {
        chat_capability: {
          type: 'string',
          description:
            'The chat_capability token from the [portal-context] line of the CURRENT user message. Copy it exactly; it expires.',
        },
        ...AGENT_ARG,
      },
      required: ['chat_capability'],
    },
  },
  {
    name: 'propose_revision',
    description:
      'Propose a change (content revision, config tweak, or any action you believe should happen) WITHOUT executing it. The proposal is written to the portal\'s two-person approval queue as a HELD action — nothing executes until a human admin approves it with a reason at /admin/approvals. Returns JSON with `status:"held"` and `pending_action_id` on success. Tell the user their request was submitted for human approval; use get_my_requests to check its status later.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_capability: {
          type: 'string',
          description:
            'The chat_capability token from the [portal-context] line of the CURRENT user message. Copy it exactly; it expires.',
        },
        target: {
          type: 'string',
          description:
            'What the revision applies to — a page, document, setting, or system area (e.g. "homepage hero copy"). Max 200 chars.',
        },
        summary: {
          type: 'string',
          description: 'One-paragraph summary of WHAT should change and WHY. Max 2000 chars.',
        },
        proposed_content: {
          type: 'string',
          description:
            'The full proposed replacement content / change specification. Max 16000 chars.',
        },
        context: {
          type: 'string',
          description:
            'Optional extra context for the human reviewer (constraints, alternatives considered). Max 2000 chars.',
        },
        ...AGENT_ARG,
      },
      required: ['chat_capability', 'target', 'summary', 'proposed_content'],
    },
  },
];

export const MCP_TOOL_NAMES = MCP_TOOL_SPECS.map((t) => t.name);
