/**
 * eslint-plugin-bobos / require-tenant-scope
 *
 * Flags Drizzle queries against scoped tables that don't carry the
 * required tenant filter (or aren't wrapped in adminScopedQuery for
 * admin-context tables). Reads packages/db/scoped-tables.json — kept
 * in sync via the `scoped-tables-in-sync` companion rule and the
 * `pnpm db:scoped-tables --check` CI gate.
 *
 * What gets checked:
 *
 *   1. db.select()…from(<var>)      — SELECT
 *      db.update(<var>)             — UPDATE
 *      db.delete(<var>)             — DELETE
 *
 *      For client-scoped tables:
 *        - require a `<var>.clientId` reference somewhere in the chain's
 *          .where() / .innerJoin() / .leftJoin() argument trees.
 *      For tenant-root tables (P1-50a session 3):
 *        - require a `<var>.id` reference in the chain's filter trees.
 *          The row IS the tenant, so `id` IS the tenant identifier. Used
 *          today by `clients`; reusable for any future table where the
 *          row's own id IS the tenant. Narrower than `user` scope (which
 *          accepts a wider row-owner key set including userId, actorUserId,
 *          etc.); narrower than `client` scope (which filters by FK).
 *      For user-scoped tables:
 *        - require ANY of: .id, .userId, .ownerUserId, .actorUserId,
 *          .proposerUserId, .approverUserId, .sessionToken, .agentSlug
 *          (the row-owner identifiers used across user-scoped tables).
 *      For inherited-scoped tables:
 *        - require an `.innerJoin(<parentVar>, ...)` or
 *          `.leftJoin(<parentVar>, ...)` to the declared parent.
 *      For admin-context tables:
 *        - require the call to be lexically inside an
 *          `adminScopedQuery(reason, fn)` callback.
 *      For platform tables:
 *        - no requirement (positive listing).
 *
 *   2. db.insert(<var>)             — INSERT
 *
 *      INSERTs are exempt: they ADD a tenant-keyed row rather than
 *      bypassing isolation, and the DB-level NOT NULL constraints on
 *      tenant columns catch missing keys at runtime. Validating that
 *      .values({...}) supplies the right key in every case is brittle
 *      (and the column constraint already enforces it).
 *
 * Whitelisting:
 *
 *   - Calls inside an `adminScopedQuery(reason, fn)` callback — the
 *     wrapper writes an audit row before `fn` runs (audited bypass).
 *     Both the `apps/web/lib/audit-log` flavor (string reason) and the
 *     `packages/shared/src/admin` flavor ({ reason, tenant_id? }) are
 *     recognized; the rule pivots on the function name only.
 *
 * File-pattern exemptions live in eslint.config.mjs (test files,
 * migrations, seeds, audit-log/security-alerts infra writers).
 *
 * Local-name handling:
 *
 *   The rule pivots on identifier name. If you `import { chatSessions
 *   as cs } from '@client/db'` the local name is `cs`; the rule won't
 *   recognize it. Aliased imports of scoped tables are unconventional
 *   in this codebase — if the pattern shows up at scale, extend the
 *   rule with ImportDeclaration tracking.
 */

const { loadScopedTables } = require('../lib/scoped-tables');
const {
  getOutermostChainCall,
  getChainMethodCalls,
  isInsideAdminScopedQuery,
  walkMemberExpressions,
} = require('../lib/ast-utils');

const USER_KEYED_PROPS = new Set([
  'id',
  'userId',
  'ownerUserId',
  'actorUserId',
  'proposerUserId',
  'approverUserId',
  'sessionToken',
  'agentSlug',
]);

const CLIENT_KEYED_PROPS = new Set(['clientId']);

// Tenant-root scope (P1-50a session 3):
//   - clients: the row IS the tenant. The canonical filter pattern is
//     `<var>.id` — clients.id IS the tenant identifier from any
//     downstream table's perspective. Distinct from `user` scope, which
//     accepts a broader row-owner key set; tenant-root is narrower
//     deliberately so the rule reports clearly when the wrong column
//     would be used.
const TENANT_ROOT_KEYED_PROPS = new Set(['id']);

// Prospect-scoped tables (P1-50a session 2):
//   - prospect_sessions: row's own `id` IS the tenant root, so `<var>.id`
//     is the canonical row-owner filter pattern.
//   - prospect_funnel_events: every row carries a non-null
//     `<var>.prospectSessionId` and joins to the parent for tenant resolution.
// Filter by either column satisfies the `prospect` scope.
const PROSPECT_KEYED_PROPS = new Set(['id', 'prospectSessionId']);

// Polymorphic-target filter columns used by the 3 foundational-doc tables
// (personae, content_pillars, brand_stories). The (target_type, target_id)
// pair addresses a row uniquely across the prospect/client target spaces;
// neither column alone is sufficient — filtering by target_id without
// target_type can collide rows across prospect_session/client domains
// (target_id=1 with target_type='prospect_session' is a different row from
// target_id=1 with target_type='client'). Both must appear together.
const POLYMORPHIC_TARGET_TYPE_PROP = 'targetType';
const POLYMORPHIC_TARGET_ID_PROP = 'targetId';

module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Require tenant filter on Drizzle queries against scoped tables',
      recommended: true,
    },
    messages: {
      missingClientFilter:
        'Query against client-scoped table `{{table}}` must filter by `{{varName}}.clientId` ' +
        'in a .where() / .innerJoin() / .leftJoin() clause, or be wrapped in adminScopedQuery(reason, fn).',
      missingTenantRootFilter:
        'Query against tenant-root table `{{table}}` must filter by `{{varName}}.id` ' +
        '(the row IS the tenant, so its own id is the canonical filter) ' +
        'in a .where() / .innerJoin() / .leftJoin() clause, or be wrapped in adminScopedQuery(reason, fn).',
      missingClientPolymorphicFilter:
        'Query against client-scoped polymorphic table `{{table}}` must filter by either ' +
        '`{{varName}}.clientId`, OR by BOTH `{{varName}}.targetType` AND `{{varName}}.targetId` together ' +
        '(the polymorphic pair — neither column alone is sufficient since target_id collides across ' +
        "target_type='prospect_session' / target_type='client' domains), " +
        'or be wrapped in adminScopedQuery(reason, fn).',
      missingProspectFilter:
        'Query against prospect-scoped table `{{table}}` must filter by `{{varName}}.id` (when the row IS the prospect tenant root) ' +
        'or `{{varName}}.prospectSessionId` (for child rows that join to the parent prospect_session), ' +
        'in a .where() / .innerJoin() / .leftJoin() clause, or be wrapped in adminScopedQuery(reason, fn).',
      missingUserFilter:
        'Query against user-scoped table `{{table}}` must filter by a row-owner column ' +
        '(id, userId, ownerUserId, actorUserId, proposerUserId, approverUserId, sessionToken, agentSlug) ' +
        'in a .where() / .innerJoin() / .leftJoin() clause, or be wrapped in adminScopedQuery(reason, fn).',
      inheritedMissingJoin:
        'Query against inherited-scoped table `{{table}}` must innerJoin/leftJoin to parent table `{{parent}}` (`{{parentVar}}`), ' +
        'or be wrapped in adminScopedQuery(reason, fn).',
      adminContextNotWrapped:
        'Query against admin-context table `{{table}}` must be wrapped in adminScopedQuery(reason, () => …). ' +
        'INSERTs are exempt (they extend the audit ledger) — only SELECT/UPDATE/DELETE need the wrapper.',
    },
    schema: [],
  },
  create(context) {
    const { byVariable, byTable, tableToVariable } = loadScopedTables();
    if (byVariable.size === 0) {
      // No scoped-tables.json found — fall through silently. The
      // scoped-tables-in-sync rule + CI gate cover the missing-file case.
      return {};
    }

    /**
     * Inspect the first argument of `db.{select,insert,update,delete}` /
     * `.from()`. If it's a known scoped-table identifier, return its entry
     * + the local var name (which may differ from the canonical entry.variable
     * if aliased — though we don't currently track aliases, so they match).
     */
    function getScopedTableTarget(arg) {
      if (!arg) return null;
      if (arg.type !== 'Identifier') return null;
      const entry = byVariable.get(arg.name);
      if (!entry) return null;
      return { entry, localName: arg.name };
    }

    function reportFor(node, entry, localName) {
      if (entry.scope === 'platform') return;

      // adminScopedQuery wraps any of these as audited bypass
      if (isInsideAdminScopedQuery(node)) return;

      const outer = getOutermostChainCall(node);
      const chain = getChainMethodCalls(outer);
      // chain is outermost-first; we want every call's args in the chain
      // EXCLUDING the .from()/.update()/.delete() call itself (whose first
      // arg IS the table identifier). That `arg-is-table-name` is not a
      // tenant filter.
      const filterArgs = [];
      for (const link of chain) {
        if (
          link.method === 'where' ||
          link.method === 'innerJoin' ||
          link.method === 'leftJoin' ||
          link.method === 'rightJoin' ||
          link.method === 'fullJoin'
        ) {
          for (const a of link.args) filterArgs.push({ method: link.method, arg: a });
        }
      }

      if (entry.scope === 'admin-context') {
        context.report({
          node,
          messageId: 'adminContextNotWrapped',
          data: { table: entry.table },
        });
        return;
      }

      if (entry.scope === 'inherited') {
        const parentVar = tableToVariable.get(entry.parent);
        // Look for an Identifier(parentVar) appearing as the first
        // positional argument of an inner/left/right/full join.
        const joinedToParent = chain.some((link) => {
          if (
            link.method !== 'innerJoin' &&
            link.method !== 'leftJoin' &&
            link.method !== 'rightJoin' &&
            link.method !== 'fullJoin'
          ) {
            return false;
          }
          const first = link.args[0];
          return first && first.type === 'Identifier' && first.name === parentVar;
        });
        if (!joinedToParent) {
          context.report({
            node,
            messageId: 'inheritedMissingJoin',
            data: {
              table: entry.table,
              parent: entry.parent,
              parentVar: parentVar || entry.parent,
            },
          });
        }
        return;
      }

      if (entry.scope === 'client') {
        // Direct client-key filter (e.g. `<var>.clientId`) is the canonical
        // pattern for tables with a real `client_id` column. Tables that
        // are client-scoped but use polymorphic (target_type, target_id)
        // addressing — personae, content_pillars, brand_stories — instead
        // qualify by carrying BOTH polymorphic columns in the same filter
        // chain. Either pattern satisfies the rule.
        const directClientFilter = filterArgs.some(({ arg }) =>
          memberExpressionMatches(arg, localName, CLIENT_KEYED_PROPS)
        );
        if (directClientFilter) return;

        const polymorphic = hasPolymorphicTargetFilter(filterArgs, localName);
        if (polymorphic) return;

        // Decide which message to report. If `targetType` exists on the
        // table's columns we treat it as polymorphic-capable and report the
        // richer message; we don't have schema-level introspection here, so
        // we fall back to the polymorphic message whenever EITHER targetType
        // OR targetId appears alone (caller probably attempted the polymorphic
        // pattern but missed one column).
        const sawTargetTypeOrId = filterArgs.some(({ arg }) =>
          memberExpressionMatches(
            arg,
            localName,
            new Set([POLYMORPHIC_TARGET_TYPE_PROP, POLYMORPHIC_TARGET_ID_PROP])
          )
        );
        context.report({
          node,
          messageId: sawTargetTypeOrId ? 'missingClientPolymorphicFilter' : 'missingClientFilter',
          data: { table: entry.table, varName: localName },
        });
        return;
      }

      if (entry.scope === 'user') {
        const filtered = filterArgs.some(({ arg }) =>
          memberExpressionMatches(arg, localName, USER_KEYED_PROPS)
        );
        if (!filtered) {
          context.report({
            node,
            messageId: 'missingUserFilter',
            data: { table: entry.table },
          });
        }
        return;
      }

      if (entry.scope === 'tenant-root') {
        // The row IS the tenant. `<var>.id` IS the canonical filter — every
        // downstream table that joins to it filters by `<table>.tenantId =
        // clients.id`, which from clients's own perspective is `<var>.id`.
        // Narrower than `user` scope: tenant-root accepts only `id`, not
        // userId / actorUserId / etc. — those don't apply.
        const filtered = filterArgs.some(({ arg }) =>
          memberExpressionMatches(arg, localName, TENANT_ROOT_KEYED_PROPS)
        );
        if (!filtered) {
          context.report({
            node,
            messageId: 'missingTenantRootFilter',
            data: { table: entry.table, varName: localName },
          });
        }
        return;
      }

      // 'prospect' scope — for tables in the prospect-funnel layer where
      // tenancy is rooted in a prospect_session. Two valid filter shapes:
      //   - `<var>.id`              — for prospect_sessions itself; the row's
      //                               own id IS the tenant root.
      //   - `<var>.prospectSessionId` — for child rows (e.g.
      //                               prospect_funnel_events) that join to
      //                               the parent prospect_session.
      // adminScopedQuery wrap is also accepted (already gated above).
      if (entry.scope === 'prospect') {
        const filtered = filterArgs.some(({ arg }) =>
          memberExpressionMatches(arg, localName, PROSPECT_KEYED_PROPS)
        );
        if (!filtered) {
          context.report({
            node,
            messageId: 'missingProspectFilter',
            data: { table: entry.table, varName: localName },
          });
        }
      }
    }

    /**
     * True if the chain's filter args contain BOTH a `<varName>.targetType`
     * AND a `<varName>.targetId` member-expression reference. The two need
     * not appear in the same arg; an `and(eq(<var>.targetType, ...),
     * eq(<var>.targetId, ...))` is split across the two `eq()` args, but the
     * top-level walker traverses the entire arg subtree so either layout
     * matches. Both columns must be present — see file-head comment for the
     * collision rationale.
     */
    function hasPolymorphicTargetFilter(filterArgs, varName) {
      let sawTargetType = false;
      let sawTargetId = false;
      for (const { arg } of filterArgs) {
        if (
          !sawTargetType &&
          memberExpressionMatches(arg, varName, new Set([POLYMORPHIC_TARGET_TYPE_PROP]))
        ) {
          sawTargetType = true;
        }
        if (
          !sawTargetId &&
          memberExpressionMatches(arg, varName, new Set([POLYMORPHIC_TARGET_ID_PROP]))
        ) {
          sawTargetId = true;
        }
        if (sawTargetType && sawTargetId) return true;
      }
      return sawTargetType && sawTargetId;
    }

    /**
     * True if any MemberExpression in `argRoot`'s subtree matches
     * `<varName>.<prop>` for a `prop` in `validProps`.
     */
    function memberExpressionMatches(argRoot, varName, validProps) {
      for (const me of walkMemberExpressions(argRoot)) {
        if (
          me.object &&
          me.object.type === 'Identifier' &&
          me.object.name === varName &&
          me.property &&
          (me.property.type === 'Identifier' || me.property.type === 'Literal') &&
          validProps.has(me.property.name || me.property.value)
        ) {
          return true;
        }
      }
      return false;
    }

    return {
      // db.select()...from(<var>)
      // The `.from()` CallExpression is what carries the table reference for
      // SELECT chains; .select() takes either no args or a projection object.
      'CallExpression[callee.type="MemberExpression"][callee.property.name="from"]'(node) {
        const target = getScopedTableTarget(node.arguments[0]);
        if (!target) return;
        // Confirm the chain is rooted in something that LOOKS like a Drizzle
        // db reference. Cheap heuristic: walk down the chain and check the
        // innermost callee object is an Identifier (e.g. `db`) or a Member
        // (e.g. `tx.someChain`). We don't gate on the exact name `db` —
        // helpers may pass a Drizzle handle through. Any chain that ends
        // at .from(scopedTable) is a query against that scoped table.
        reportFor(node, target.entry, target.localName);
      },

      // db.update(<var>)
      'CallExpression[callee.type="MemberExpression"][callee.property.name="update"]'(node) {
        const target = getScopedTableTarget(node.arguments[0]);
        if (!target) return;
        reportFor(node, target.entry, target.localName);
      },

      // db.delete(<var>)
      'CallExpression[callee.type="MemberExpression"][callee.property.name="delete"]'(node) {
        const target = getScopedTableTarget(node.arguments[0]);
        if (!target) return;
        reportFor(node, target.entry, target.localName);
      },
      // INSERTs are intentionally NOT visited — they ADD rows rather than
      // bypassing isolation. NOT NULL on tenant columns catches missing keys
      // at runtime. (Phase 1 may add a stricter check that .values() includes
      // the tenant key — listed as a follow-up.)
    };
  },
};
