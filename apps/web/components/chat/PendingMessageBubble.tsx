/**
 * Renders a single optimistic user message — pending or failed.
 *
 * Mirrors the user-side bubble shape from MessageView (right-aligned,
 * primary background, whitespace-pre-wrap) so the optimistic version
 * looks visually continuous with the persisted version after the
 * server-side reconcile.
 *
 * Two visual states:
 *
 *   - pending: 60% opacity on the bubble + "Sending…" italic caption
 *     below. Subtle enough that the user doesn't think the message is
 *     malformed; obvious enough that they know it hasn't landed yet.
 *
 *   - failed: 2px destructive border on the bubble + "Failed to send."
 *     caption + "Tap to retry" ghost button. The bubble itself stays
 *     the primary-bg color so the user can still read what they sent.
 *
 * Pure presentational — no state, no effects. ChatSurface owns the
 * pending/failed lists and the retry handler.
 */

import { Button, Stack, Text } from '@client/ui';

interface PendingMessageBubbleProps {
  content: string;
  status: 'pending' | 'failed';
  /** Required when status === 'failed'; ignored otherwise. */
  onRetry?: () => void;
  /** Disables the retry button — used while another send is in flight. */
  retryDisabled?: boolean;
}

export function PendingMessageBubble({
  content,
  status,
  onRetry,
  retryDisabled,
}: PendingMessageBubbleProps) {
  return (
    <div className="flex justify-end">
      <Stack gap={2} className="max-w-[85%] items-end text-right">
        <Text variant="caption" className="text-muted-foreground">
          You
        </Text>

        <div
          className={
            status === 'pending'
              ? 'rounded-2xl px-4 py-3 text-sm break-words whitespace-pre-wrap bg-primary text-primary-foreground opacity-60'
              : 'rounded-2xl px-4 py-3 text-sm break-words whitespace-pre-wrap bg-primary text-primary-foreground border-2 border-destructive'
          }
        >
          {content}
        </div>

        {status === 'pending' ? (
          <Text variant="caption" className="italic text-muted-foreground">
            Sending…
          </Text>
        ) : (
          <Stack direction="row" gap={2} align="center">
            <Text variant="caption" className="text-destructive">
              Failed to send.
            </Text>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={onRetry}
              disabled={retryDisabled}
            >
              Tap to retry
            </Button>
          </Stack>
        )}
      </Stack>
    </div>
  );
}
