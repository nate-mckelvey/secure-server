/**
 * packages/eslint-plugin-bobos/lib/ast-utils.js
 *
 * Shared AST helpers for the three rules. All helpers operate on plain
 * eslint AST nodes — no `@typescript-eslint/utils` runtime dependency.
 */

/**
 * Walk OUT from `node` collecting consecutive chained method calls. Given
 * the .from(X) CallExpression in `db.select().from(X).where(Y).limit(Z)`,
 * this walks to the .limit(Z) call (the outermost) and returns the chain
 * tail.
 */
function getOutermostChainCall(node) {
  let current = node;
  while (
    current.parent &&
    current.parent.type === 'MemberExpression' &&
    current.parent.object === current &&
    current.parent.parent &&
    current.parent.parent.type === 'CallExpression' &&
    current.parent.parent.callee === current.parent
  ) {
    current = current.parent.parent;
  }
  return current;
}

/**
 * Walk DOWN through the chain rooted at `outerCall`, collecting every
 * `.method()` invocation in order from outermost to innermost. Returns
 * an array of `{ method, args, callNode }` (outermost first).
 */
function getChainMethodCalls(outerCall) {
  const out = [];
  let current = outerCall;
  while (current && current.type === 'CallExpression') {
    const callee = current.callee;
    if (!callee || callee.type !== 'MemberExpression') break;
    const propName = callee.property && (callee.property.name || callee.property.value);
    if (!propName) break;
    out.push({ method: propName, args: current.arguments, callNode: current });
    current = callee.object;
    if (!current) break;
    if (current.type !== 'CallExpression') break;
  }
  return out;
}

/**
 * Walk UP from `node` looking for an enclosing `adminScopedQuery(reason, fn)`
 * call where the lineage passes through the SECOND argument (the callback).
 * Recognizes both the `apps/web/lib/audit-log` flavor (string reason) and
 * the `packages/shared/src/admin` flavor (string | { reason, ... }) — both
 * use the function name `adminScopedQuery`.
 *
 * Returns true when `node` sits inside such a callback.
 */
function isInsideAdminScopedQuery(node) {
  let child = node;
  let parent = node.parent;
  while (parent) {
    if (
      parent.type === 'CallExpression' &&
      parent.callee &&
      isAdminScopedQueryCallee(parent.callee) &&
      parent.arguments &&
      parent.arguments.length >= 2 &&
      parent.arguments[1] === findCallbackArg(child, parent)
    ) {
      return true;
    }
    child = parent;
    parent = parent.parent;
  }
  return false;
}

function isAdminScopedQueryCallee(callee) {
  if (callee.type === 'Identifier') {
    return callee.name === 'adminScopedQuery';
  }
  if (callee.type === 'MemberExpression') {
    const prop = callee.property;
    return prop && (prop.name === 'adminScopedQuery' || prop.value === 'adminScopedQuery');
  }
  return false;
}

/**
 * Given the chain we walked up through (immediate `child` ancestor of the
 * `parent` CallExpression), determine which argument of `parent` contains
 * `child`. Returns that argument node, or null.
 */
function findCallbackArg(child, parent) {
  if (!parent.arguments) return null;
  for (const arg of parent.arguments) {
    if (arg === child || isAncestorOf(arg, child)) return arg;
  }
  return null;
}

function isAncestorOf(maybeAncestor, node) {
  let current = node;
  while (current) {
    if (current === maybeAncestor) return true;
    current = current.parent;
  }
  return false;
}

/**
 * Walk the AST rooted at `root` and yield every Identifier node. Used by
 * the require-tenant-scope rule to scan .where() / .join() argument trees
 * for required-column references.
 */
function* walkIdentifiers(root) {
  if (!root || typeof root !== 'object') return;
  if (root.type === 'Identifier') {
    yield root;
    return;
  }
  for (const key of Object.keys(root)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue;
    const value = root[key];
    if (Array.isArray(value)) {
      for (const child of value) {
        if (child && typeof child === 'object' && child.type) {
          yield* walkIdentifiers(child);
        }
      }
    } else if (value && typeof value === 'object' && value.type) {
      yield* walkIdentifiers(value);
    }
  }
}

/**
 * Walk the AST rooted at `root` and yield every MemberExpression node.
 */
function* walkMemberExpressions(root) {
  if (!root || typeof root !== 'object') return;
  if (root.type === 'MemberExpression') {
    yield root;
  }
  for (const key of Object.keys(root)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue;
    const value = root[key];
    if (Array.isArray(value)) {
      for (const child of value) {
        if (child && typeof child === 'object' && child.type) {
          yield* walkMemberExpressions(child);
        }
      }
    } else if (value && typeof value === 'object' && value.type) {
      yield* walkMemberExpressions(value);
    }
  }
}

module.exports = {
  getOutermostChainCall,
  getChainMethodCalls,
  isInsideAdminScopedQuery,
  walkIdentifiers,
  walkMemberExpressions,
};
