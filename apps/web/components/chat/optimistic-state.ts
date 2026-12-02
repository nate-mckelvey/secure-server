/**
 * State machine + reducers for the optimistic chat-input flow.
 *
 * Two pieces of state coexist:
 *
 *   - `optimisticPending` — items that exist ONLY during an in-flight
 *     server action transition. Driven by React's useOptimistic so they
 *     auto-clear when the transition settles (success or fail). Never
 *     persists across commits.
 *
 *   - `failed` — items the server action threw on. We can't keep these in
 *     useOptimistic because optimistic state resets on transition end —
 *     including failed transitions. So failed items live in plain
 *     useState, where they persist until the user retries (or refreshes
 *     and they're lost, per the agreed S37 design — see Fork 3).
 *
 * Both lists key on the same `id`, which is the client-generated
 * idempotency UUID. That guarantees a "tap to retry" reuses the same key
 * the original attempt used, so the server-side dedup catches the case
 * where the original request actually succeeded after the network glitch.
 *
 * The reducers below are pure so they can be unit-tested without a
 * React render. ChatSurface wires them into useOptimistic +
 * setFailed/setOptimistic calls.
 */

export interface OptimisticPendingMessage {
  /** Client-generated UUID — also the idempotency_key on the server. */
  id: string;
  /** Trimmed user content. */
  content: string;
}

export interface FailedMessage {
  id: string;
  content: string;
}

/**
 * useOptimistic reducer for the pending list. Always appends — duplicates
 * are prevented at the call site (we never call addOptimistic for the
 * same id twice within one transition).
 */
export function pendingReducer(
  state: OptimisticPendingMessage[],
  item: OptimisticPendingMessage
): OptimisticPendingMessage[] {
  return [...state, item];
}

/**
 * Compute the next failed list when an in-flight item throws.
 *
 * Replaces any existing failed entry with the same id so a retry-of-a-
 * retry doesn't double-stack. Append-not-prepend so order matches insert
 * order (oldest failure appears first).
 */
export function appendFailed(state: FailedMessage[], item: FailedMessage): FailedMessage[] {
  const filtered = state.filter((f) => f.id !== item.id);
  return [...filtered, item];
}

/**
 * Compute the next failed list when a retry begins. Drops the item from
 * the failed list (it's about to be added to optimistic pending). If the
 * retry fails again, appendFailed will re-add it.
 */
export function dropFailed(state: FailedMessage[], id: string): FailedMessage[] {
  return state.filter((f) => f.id !== id);
}

/**
 * UUID shape the server expects on the idempotency_key column. Matches
 * `crypto.randomUUID()` output (RFC 4122 v4 hex form). Validating here
 * lets the server-side action reject malformed keys before the SELECT-
 * before-INSERT dedup check.
 */
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidIdempotencyKey(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}
