/**
 * Renders the message stream for one chat session.
 *
 * Server Component. Receives messages already loaded by the route.
 */

import { Stack, Text } from '@client/ui';

import { MessageView } from './MessageView';

interface MessageListProps {
  sessionId: number;
  messages: Array<{
    id: number;
    role: string;
    contentMarkdown: string;
    structuredPayload: unknown;
    createdAt: Date | null;
  }>;
}

export function MessageList({ sessionId, messages }: MessageListProps) {
  if (messages.length === 0) {
    return (
      <div className="flex h-full items-center justify-center">
        <Text variant="muted" className="text-center max-w-prose">
          No messages yet. Describe your business and what you&rsquo;re trying to grow — the agent
          will start mapping your foundational docs.
        </Text>
      </div>
    );
  }

  return (
    <Stack gap={5}>
      {messages.map((m) => (
        <MessageView key={m.id} sessionId={sessionId} message={m} />
      ))}
    </Stack>
  );
}
