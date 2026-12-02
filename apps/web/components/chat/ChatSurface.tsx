/**
 * ChatSurface — Client Component shell that wraps the server-rendered
 * MessageList + MessageInput with optimistic-UI behavior.
 *
 * Responsibilities (S37 / Path AG):
 *
 *   1. Hold an optimistic-pending list via useOptimistic. New submits
 *      addOptimistic immediately so the user's bubble renders in the
 *      pending state during the 10-30s round-trip; the list auto-clears
 *      when the transition settles AND revalidatePath flushes a new
 *      RSC tree (the persisted user/assistant turns appear in `children`).
 *
 *   2. Hold a separate failed list via useState — useOptimistic resets
 *      on transition end including failed transitions, so failures need
 *      to live in regular state where they persist until the user clicks
 *      "Tap to retry" (or refreshes).
 *
 *   3. Wire the scroll-pin layout effect: pin-to-bottom always on user-
 *      driven inserts, pin-only-if-near-bottom on server-driven inserts.
 *      Decision logic lives in scroll-pin.ts (pure, unit-tested).
 *
 *   4. Generate a fresh idempotency UUID per submit attempt and reuse
 *      the same UUID on retry so the server-side dedup catches duplicate
 *      inserts when the original request actually succeeded after a
 *      network glitch.
 *
 *   5. "Abort-on-unmount" semantics: a mounted-ref guards the catch
 *      handler so failed-state updates after navigation are suppressed.
 *      The server-side request is NOT cancelled — if the user navigates
 *      away mid-flight we still want their message persisted.
 *
 * Data flow:
 *
 *   ChatSessionPage (RSC)
 *     loads messages → renders MessageList → passes as `children`.
 *     Also passes `messageCount` so ChatSurface can react to revalidate-
 *     Path insertions. When the count grows, useOptimistic resets and
 *     scroll-pin re-runs.
 *
 *   ChatSurface (this component)
 *     wraps `children` + appends optimistic-pending + failed bubbles
 *     below it. Submit/retry call into the `sendMessage` Server Action
 *     with an idempotencyKey field added to the FormData.
 */

'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useOptimistic,
  useRef,
  useState,
  useTransition,
  type ReactNode,
} from 'react';

import { Stack } from '@client/ui';

import { MessageInput } from './MessageInput';
import { PendingMessageBubble } from './PendingMessageBubble';
import {
  appendFailed,
  dropFailed,
  pendingReducer,
  type FailedMessage,
  type OptimisticPendingMessage,
} from './optimistic-state';
import { decidePin, DEFAULT_NEAR_BOTTOM_PX } from './scroll-pin';

interface ChatSurfaceProps {
  sessionId: number;
  /** Server Action — same signature as actions.ts/sendMessage. */
  sendMessage: (formData: FormData) => Promise<void>;
  /** Server-rendered MessageList output, passed through unchanged. */
  children: ReactNode;
  /** Count of persisted server-rendered messages. Drives scroll-pin reset. */
  messageCount: number;
}

export function ChatSurface({ sessionId, sendMessage, children, messageCount }: ChatSurfaceProps) {
  const [optimisticPending, addOptimisticPending] = useOptimistic<
    OptimisticPendingMessage[],
    OptimisticPendingMessage
  >([], pendingReducer);

  const [failed, setFailed] = useState<FailedMessage[]>([]);
  const [isPending, startTransition] = useTransition();

  const containerRef = useRef<HTMLDivElement>(null);
  const prevOptimisticCountRef = useRef(0);
  const prevMessageCountRef = useRef(messageCount);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // useLayoutEffect so the scroll adjustment happens BEFORE the browser
  // paints — avoids a flash where the new content is visible but the
  // scroll hasn't snapped to it yet.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const decision = decidePin({
      prevOptimisticCount: prevOptimisticCountRef.current,
      nextOptimisticCount: optimisticPending.length,
      prevMessageCount: prevMessageCountRef.current,
      nextMessageCount: messageCount,
      scroll: {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      },
      nearBottomThresholdPx: DEFAULT_NEAR_BOTTOM_PX,
    });

    prevOptimisticCountRef.current = optimisticPending.length;
    prevMessageCountRef.current = messageCount;

    if (decision === 'pin') {
      el.scrollTop = el.scrollHeight;
    }
  }, [optimisticPending.length, messageCount]);

  const fire = useCallback(
    (content: string, idempotencyKey: string) => {
      const fd = new FormData();
      fd.set('sessionId', String(sessionId));
      fd.set('content', content);
      fd.set('idempotencyKey', idempotencyKey);

      // Drop from failed list synchronously — if this is a retry we don't
      // want the failed bubble to flicker alongside the new pending one.
      setFailed((prev) => dropFailed(prev, idempotencyKey));

      startTransition(async () => {
        addOptimisticPending({ id: idempotencyKey, content });
        try {
          await sendMessage(fd);
        } catch {
          if (!mountedRef.current) return;
          // Push into the failed list. The optimistic-pending entry will
          // drop when this transition settles; the failed entry takes its
          // place visually. We intentionally don't surface the underlying
          // error message — the user-facing affordance is "Tap to retry";
          // server-side details are already in Sentry from the action.
          setFailed((prev) => appendFailed(prev, { id: idempotencyKey, content }));
        }
      });
    },
    [sessionId, sendMessage, addOptimisticPending]
  );

  const handleSubmit = useCallback(
    (content: string, idempotencyKey: string) => {
      fire(content, idempotencyKey);
    },
    [fire]
  );

  const handleRetry = useCallback(
    (item: FailedMessage) => {
      fire(item.content, item.id);
    },
    [fire]
  );

  return (
    <Stack gap={5}>
      <div
        ref={containerRef}
        className="rounded-xl border border-border bg-card px-4 sm:px-6 py-6 min-h-[40vh] max-h-[70vh] overflow-y-auto"
      >
        {children}
        {optimisticPending.length > 0 || failed.length > 0 ? (
          <Stack gap={5} className="mt-5">
            {optimisticPending.map((p) => (
              <PendingMessageBubble key={p.id} content={p.content} status="pending" />
            ))}
            {failed.map((f) => (
              <PendingMessageBubble
                key={f.id}
                content={f.content}
                status="failed"
                onRetry={() => handleRetry(f)}
                retryDisabled={isPending}
              />
            ))}
          </Stack>
        ) : null}
      </div>

      <div className="rounded-xl border border-border bg-card px-4 sm:px-6 py-4">
        <MessageInput sessionId={sessionId} isPending={isPending} onSubmit={handleSubmit} />
      </div>
    </Stack>
  );
}
