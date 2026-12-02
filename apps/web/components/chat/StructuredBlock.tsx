/**
 * Renders one block from a chat_messages.structured_payload entry.
 *
 * Discriminated-union switch over ChatMessageBlock from @client/shared/chat.
 * Adding a new block kind requires:
 *   1. Extending ChatMessageBlockSchema in packages/shared/src/chat.ts.
 *   2. Adding a case to the switch below.
 *   3. (Optional) wiring whatever server action the new block needs into
 *      apps/web/app/chat/actions.ts.
 *
 * Server component — button-group action buttons render as <form> elements
 * posting to handleStructuredAction. No client JS needed for the round-trip.
 */

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Stack,
  Text,
  Button,
} from '@client/ui';
import type { ChatMessageBlock } from '@client/shared';

import { handleStructuredAction } from '../../app/chat/actions';

interface StructuredBlockProps {
  block: ChatMessageBlock;
  sessionId: number;
}

export function StructuredBlock({ block, sessionId }: StructuredBlockProps) {
  switch (block.kind) {
    case 'text':
      return (
        <Text variant="body" className="whitespace-pre-wrap">
          {block.text}
        </Text>
      );

    case 'card':
      return (
        <Card>
          <CardHeader>
            <CardTitle>{block.title}</CardTitle>
            {block.description ? <CardDescription>{block.description}</CardDescription> : null}
          </CardHeader>
          {block.rows && block.rows.length > 0 ? (
            <CardContent>
              <dl className="divide-y divide-border text-sm">
                {block.rows.map((row, i) => (
                  <div key={i} className="flex items-baseline justify-between py-2 gap-4">
                    <dt className="text-muted-foreground shrink-0">{row.label}</dt>
                    <dd className="font-medium text-right truncate">{row.value}</dd>
                  </div>
                ))}
              </dl>
            </CardContent>
          ) : null}
        </Card>
      );

    case 'button-group':
      return (
        <Stack direction="row" gap={2} wrap>
          {block.buttons.map((btn, i) => (
            <form key={i} action={handleStructuredAction}>
              <input type="hidden" name="sessionId" value={sessionId} />
              <input type="hidden" name="actionId" value={btn.actionId} />
              <Button
                type="submit"
                size="sm"
                variant={
                  btn.variant === 'primary'
                    ? 'primary'
                    : btn.variant === 'destructive'
                      ? 'destructive'
                      : 'secondary'
                }
              >
                {btn.label}
              </Button>
            </form>
          ))}
        </Stack>
      );

    case 'tool-call': {
      const dotClass =
        block.status === 'success'
          ? 'bg-emerald-500'
          : block.status === 'error'
            ? 'bg-destructive'
            : 'bg-amber-500 animate-pulse';
      return (
        <div className="inline-flex items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          <span aria-hidden="true" className={`h-2 w-2 rounded-full ${dotClass}`} />
          <span className="font-medium text-foreground">{block.toolName}</span>
          {block.summary ? <span>· {block.summary}</span> : null}
        </div>
      );
    }

    case 'progress-bar': {
      const pct = Math.round((block.completed / block.total) * 100);
      return (
        <div className="rounded-md border border-border bg-muted/30 px-3 py-2 space-y-1.5">
          <div className="flex items-baseline justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">{block.title}</span>
            <span className="text-muted-foreground tabular-nums">
              {block.completed}/{block.total}
            </span>
          </div>
          <div
            className="h-1.5 w-full overflow-hidden rounded-full bg-border"
            role="progressbar"
            aria-valuenow={block.completed}
            aria-valuemin={0}
            aria-valuemax={block.total}
          >
            <div className="h-full bg-emerald-500" style={{ width: `${pct}%` }} />
          </div>
          {block.stepLabels && block.stepLabels.length === block.total ? (
            <div className="flex justify-between text-[10px] uppercase tracking-wide text-muted-foreground pt-0.5">
              {block.stepLabels.map((label, i) => (
                <span
                  key={i}
                  className={i < block.completed ? 'text-emerald-600 font-medium' : undefined}
                >
                  {label}
                </span>
              ))}
            </div>
          ) : null}
          {block.caption ? <Text variant="caption">{block.caption}</Text> : null}
        </div>
      );
    }
  }
}
