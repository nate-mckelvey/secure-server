/**
 * Scroll-pin helpers for ChatSurface.
 *
 * Pure functions extracted so the pin/no-pin decision logic can be unit-
 * tested without spinning up jsdom. ChatSurface wires them into a layout
 * effect against a real container ref.
 *
 * Two distinct triggers, two distinct rules:
 *
 *   1. User-driven insert (optimistic pending grew) — ALWAYS pin to bottom.
 *      The user just pressed send; their intent is "show me what I just
 *      submitted." This wins regardless of where they were scrolled.
 *
 *   2. Server-driven insert (persisted message count grew via revalidate-
 *      Path) — pin ONLY if the user is currently within `nearBottomPx`
 *      of the bottom. Otherwise leave their scroll alone — they were
 *      reading history while the assistant turn was generating, and we
 *      shouldn't yank them back. 100px is the standard chat-UX threshold;
 *      anything tighter feels jumpy on touch devices, anything looser
 *      grabs the user when they meant to read up.
 *
 * The pin/no-pin decision is computed up front (pure) and applied by
 * ChatSurface's layout effect against the real DOM. That separation lets
 * the unit tests pin (heh) the heuristic without a real browser.
 */

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/**
 * True when the bottom of the scrollable element is within `thresholdPx`
 * of the visible viewport. Includes the threshold value (≤, not <).
 */
export function isNearBottom(metrics: ScrollMetrics, thresholdPx: number): boolean {
  const distance = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  return distance <= thresholdPx;
}

export interface PinDecisionInput {
  /** Number of optimistic-pending items in the previous render. */
  prevOptimisticCount: number;
  /** Number of optimistic-pending items in the current render. */
  nextOptimisticCount: number;
  /** Number of server-rendered persisted messages in the previous render. */
  prevMessageCount: number;
  /** Number of server-rendered persisted messages in the current render. */
  nextMessageCount: number;
  /** Current scroll metrics from the container ref. */
  scroll: ScrollMetrics;
  /** Threshold in pixels for "near bottom" on server-driven inserts. */
  nearBottomThresholdPx: number;
}

export type PinDecision = 'pin' | 'leave';

/**
 * Decide whether to scroll the chat container to the bottom on the
 * current render. Called from a layout effect AFTER React has committed
 * the new content to the DOM (so scroll metrics reflect post-insert
 * geometry).
 */
export function decidePin(input: PinDecisionInput): PinDecision {
  const optimisticGrew = input.nextOptimisticCount > input.prevOptimisticCount;
  const messageGrew = input.nextMessageCount > input.prevMessageCount;

  if (optimisticGrew) {
    // User just submitted — pin unconditionally.
    return 'pin';
  }
  if (messageGrew) {
    // Server-driven insert (assistant turn arrived, or another tab posted).
    // Pin only if the user is still within the near-bottom band.
    return isNearBottom(input.scroll, input.nearBottomThresholdPx) ? 'pin' : 'leave';
  }
  // Counts shrank or stayed flat — no scroll change. Optimistic→persisted
  // reconciliation routes through the messageGrew branch on the same render
  // (server count goes up by ≥ 1 user turn) so the leave/pin decision is
  // already covered there.
  return 'leave';
}

/**
 * Default near-bottom threshold for server-driven inserts. Pulled into a
 * named constant so tests + ChatSurface stay in sync.
 */
export const DEFAULT_NEAR_BOTTOM_PX = 100;
