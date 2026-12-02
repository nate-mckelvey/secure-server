/**
 * Renders a single chat message — role label + prose body + any
 * structured-payload blocks.
 *
 * Server Component. The structured payload is parsed once via
 * parseChatMessagePayload (soft-fails to null on schema drift); blocks are
 * rendered in array order BELOW the prose body.
 *
 * Assistant prose renders through MarkdownProse (sanitized GFM-flavored
 * markdown — bold/italic/lists/links/tables, no images, no raw HTML).
 * User prose stays literal `whitespace-pre-wrap` so a prospect typing
 * `**important**` doesn't bold.
 */

import { parseChatMessagePayload } from '@client/shared';
import { Stack, Text } from '@client/ui';

import { MarkdownProse } from './MarkdownProse';
import { StructuredBlock } from './StructuredBlock';

const ROLE_LABEL: Record<string, string> = {
  user: 'You',
  assistant: 'Client Portal',
  system: 'System',
  tool: 'Tool',
};

interface MessageViewProps {
  sessionId: number;
  message: {
    id: number;
    role: string;
    contentMarkdown: string;
    structuredPayload: unknown;
    createdAt: Date | null;
  };
}

export function MessageView({ sessionId, message }: MessageViewProps) {
  const isUser = message.role === 'user';
  const isSystem = message.role === 'system';
  const payload = parseChatMessagePayload(message.structuredPayload);
  const label = ROLE_LABEL[message.role] ?? message.role;

  if (isSystem) {
    return (
      <div className="mx-auto max-w-prose">
        <Text variant="caption" className="italic text-center">
          {message.contentMarkdown}
        </Text>
      </div>
    );
  }

  return (
    <div className={isUser ? 'flex justify-end' : 'flex justify-start'}>
      <Stack
        gap={2}
        className={`max-w-[85%] ${isUser ? 'items-end text-right' : 'items-start text-left'}`}
      >
        <Text variant="caption" className="text-muted-foreground">
          {label}
        </Text>

        <div
          className={`rounded-2xl px-4 py-3 text-sm break-words ${
            isUser
              ? 'whitespace-pre-wrap bg-primary text-primary-foreground'
              : 'bg-card border border-border text-card-foreground'
          }`}
        >
          {isUser ? message.contentMarkdown : <MarkdownProse content={message.contentMarkdown} />}
        </div>

        {payload && payload.blocks.length > 0 ? (
          <Stack gap={2} className={`w-full ${isUser ? 'items-end' : 'items-start'}`}>
            {payload.blocks.map((block, i) => (
              <StructuredBlock key={i} block={block} sessionId={sessionId} />
            ))}
          </Stack>
        ) : null}
      </Stack>
    </div>
  );
}
